# The kit: reference clients for Open Plugin Analytics

Three small clients that follow [SPEC.md](../SPEC.md) 0.1, sections 3 to 7. Use them as they are, or
read them as a worked example of the client rules.

| Folder | What it is | For |
|---|---|---|
| [juce/opa](juce/opa) | A JUCE module, C++17, headers plus one small source file. | Plugins and standalone apps. |
| [js/opa.js](js/opa.js) | One ES2019 file with no dependencies. A classic script, so it loads from `file://`. | Add-ons that are web pages in a web view. |
| [installer](installer) | A POSIX shell script and a PowerShell script. | Installers and uninstallers. |
| [tests](tests) | A local catcher and one test file for each client. | Checking your own integration. |

Status: version 0.1.0, first cut. See [what is tested and what is not](#what-is-tested-and-what-is-not)
before you ship it.

## Where events go

The kit points at the hosted receiver at [audiopluginanalytics.com](https://audiopluginanalytics.com)
by default. You give it your project key and nothing else:

```cpp
opa::Client analytics { "example-synth", opa::hosted ("your-project-key"), options };
```

Running your own receiver is one line. Any server that follows section 8 of the spec will do:

```cpp
opa::Client analytics { "example-synth", opa::remote ("https://stats.example.com/in"), options };
```

The same two calls exist in the JavaScript client (`OPA.hosted`, `OPA.remote`), and the installer
scripts take `--key` or `--remote`.

Whichever you choose, the rules of section 6.1 hold in all three clients:

- The remote is fixed in your build. Nothing from the network can change it, and a redirect is
  not followed.
- It must be HTTPS. Plain HTTP is accepted for `localhost`, `127.0.0.1` and `[::1]` only.
- For a test, the environment variable `OPA_REMOTE` replaces it (in a web page, a global
  variable of that name set before the script loads). The same HTTPS rule applies. Turn the
  override off in a release build with `allowEnvironmentOverride = false` if you prefer.
- [Dev mode](#dev-mode) adds log lines and keeps your own runs apart from real ones.

## The JUCE client

### Adding it

With CMake:

```cmake
juce_add_module(path/to/open-plugin-analytics/kit/juce/opa)
target_link_libraries(YourPlugin PRIVATE opa)
```

With the Projucer, add `kit/juce/opa` as a module. It needs `juce_core` and `juce_events` and
nothing else. On Linux, HTTPS goes through curl: with CMake, pass `NEEDS_CURL TRUE` to
`juce_add_plugin` or `juce_add_console_app`, which defines `JUCE_USE_CURL=1` and links curl.

### Starting it

```cpp
#include <opa/opa.h>

opa::Options options;
options.developer    = "example-audio";                 // your folder name on disk, never sent
options.version      = JucePlugin_VersionString;
options.consentModel = opa::ConsentModel::optIn;        // the default; see "What you still decide"
opa::describeHost (options);                            // fills host and format in a plugin

opa::Client analytics { "example-synth", opa::hosted ("your-project-key"), options };
```

Make a client wherever it suits you. One in each plugin instance is fine: every client in a
process that names the same product shares one queue and one sending thread, and `launched` is
still sent once. `launched`, `first_run`, `upgraded` and `crashed` send themselves.

### Consent and the settings page

```cpp
if (analytics.needsConsentPrompt())
    showYourNoticeOrQuestion();                         // then call setConsent with the answer

analytics.setConsent (opa::Consent::granted);
analytics.setConsent (opa::Consent::denied);            // the switch of promise P4

// What promise P5 asks you to show beside the switch:
analytics.installId();                                  // with a way to copy it
analytics.remoteHost();                                 // "audiopluginanalytics.com"
```

`setConsent (denied)` stops recording at once, deletes everything queued, sends one `opt_out` and
goes silent. Turning it back on sends one `opt_in`. `DO_NOT_TRACK=1` in the environment is
treated as denied, and so is a `denied` from a host that offers one switch for every product
(`setHostConsent`).

### Sending events

```cpp
analytics.opened();
analytics.panelOpened ("sounds");
analytics.controlChanged ("cutoff", 1200.0);            // one for each control a minute, with where it was left
analytics.presetLoadedFactory ("Glass Pad");
analytics.presetLoaded (name, factoryPresetNames);      // a name the person made never travels
analytics.errorShown (message, yourErrorReasons);       // anything not on your list becomes "other"
analytics.linkOpened ("manual");                        // your own label for the link, never its address
analytics.licenseActivated ("ilok", opa::Label ("pro"));
analytics.updateOffered ("1.5.0");
analytics.track ("sequence_exported", opa::Props().number ("steps", 16).flag ("swing", false));
analytics.panelClosed ("sounds");                       // carries the dwell time
analytics.closed();
```

Text values are `opa::Label`s. A Label builds from a string literal and from nothing else, so a
`juce::String` that came from a file dialog, a text box or the host does not compile as one. When
you hold a runtime string that really is yours, pass it through an `opa::Allowed` list, which
returns a placeholder for anything that is not on it, or say so in the code with
`opa::Label::own`. That is how the client keeps promise P2 and rule C8.

Call the client from the message thread or from a thread of your own. Never call it from the
audio thread: it takes a lock and allocates.

### If you already use juce::Analytics

```cpp
opa::AnalyticsRules rules;
rules.allow ("theme", { "dark", "light" }).allowAnyValueFor ("page");

juce::Analytics::getInstance()->addDestination (new opa::JuceAnalyticsDestination (analytics, rules));
```

Your call sites stay as they are. Event names and keys are made to fit the standard's pattern
("Preset Loaded" becomes `preset_loaded`). Text is sent only when you listed it for its key, or
stated that every value under that key is yours. All other text becomes `other`. The user ID and
the user properties of `juce::Analytics` are never sent.

### How it behaves

- **Its own thread.** One owned thread does all file and network work. It is a member, it is
  joined in the destructor, and a send in flight is cancelled first, so it cannot outlive the
  module that holds its code. Nothing runs on the audio thread, the message thread, a timer or a
  detached thread.
- **Schedule.** About 20 seconds after launch, then hourly, and whenever 20 events are waiting.
  At most 25 events and 64 KB for each request.
- **Queue.** A file that survives a restart, capped at 500 events by default, oldest dropped
  first. Events that wait through an update keep the version they happened under.
- **Answers.** `202` removes the batch. `400` and `422` drop it without a retry. `410` clears the
  queue and stops the client for good. `429`, anything else and no answer keep the batch for the
  next scheduled send.
- **Crashes.** No crash handler, signal handler or exception filter is installed, ever. A marker
  file is written when a run starts and deleted on a clean exit. A marker whose process is gone
  becomes one `crashed` event at the next launch.
- **Quiet.** Nothing is sent when the product closes. What is left goes out at the next launch.

### Files on disk

```
<per-user data folder>/<developer>/opa/<product>/install.txt     install_id and consent
<per-user data folder>/<developer>/opa/<product>/state.txt
<per-user data folder>/<developer>/opa/<product>/queue.jsonl
<per-user data folder>/<developer>/opa/<product>/run-*.marker
```

The per-user data folder is `~/Library/Application Support` on macOS, `%APPDATA%` on Windows
and `~/.config` on Linux. With `Sharing::acrossDeveloperProducts`, `install.txt` moves up to
`<developer>/opa/` and all your products share it. The files are plain text, so you can read
them. Two copies of a product running at once share them safely through one JUCE
`InterProcessLock`, which keeps an empty lock file of its own in JUCE's usual place.

## The JavaScript client

For an add-on that is a web page. Copy `opa.js` beside your page and load it with a plain script
tag. It is not a module, so it also works where the page is opened from `file://`.

```html
<script src="opa.js"></script>
<script>
  var analytics = OPA.create({
    product: 'example-mixer-panel',
    developer: 'example-audio',
    remote: OPA.hosted('your-project-key'),      // or OPA.remote('https://stats.example.com/in')
    version: '0.5.2',
    host: 'example-daw',
    hostVersion: '3.1.2',
    labels: {                                    // your own strings, by prop key
      panel: ['sounds', 'mixer'],
      control: ['gain', 'pan'],
      preset: ['Glass Pad', 'Warm Keys'],
      link: ['manual', 'store']
    }
  });

  analytics.panelOpened('sounds');
  analytics.presetLoaded(name);                  // on the preset list: sent. Not on it: "user", no name
  analytics.linkOpened('manual');                // a label on the link list, never the address
</script>
```

It behaves like the JUCE client, with `kind` and `format` set to `addon`, `localStorage` for the
Install ID, the consent choice and the queue, and `fetch` for sending. The helpers have the same
names. What differs:

- **Text values go through lists.** JavaScript cannot tell a literal from a string the person
  typed, so a text value travels only when it is in `labels` for its key (add more later with
  `analytics.allow(key, values)`) or wrapped in `OPA.own(text)`. Any other text becomes `other`.
- **Storage is required.** Where `localStorage` is missing or blocked the client stays silent,
  because it would have nowhere to keep the choice or the Install ID. Pass `storage` if your host
  gives you a store of its own with `getItem`, `setItem` and `removeItem`. In a host whose web view
  is Apple's WebKit, what a page stores can be wiped until the person has clicked in it once: see
  what we saw inside LUNA on macOS, under what is tested.
- **It waits for the first use.** Until the person first clicks, taps or presses a key in the
  page, the client makes no Install ID, records nothing and sends nothing. `first_run` and
  `launched` are held and recorded at that moment, and sent soon after. From the next start on,
  the Install ID is found and nothing waits. So each installation is counted once, even in a web
  view that wipes storage, and an add-on that is opened and never touched is not counted at all.
  `analytics.isWaitingForInteraction()` says which state you are in, and `analytics.installId()`
  is empty until the wait is over. Pass `waitForInteraction: false` to make the Install ID at
  load instead.
- **Inside LUNA, use `OPA.createInLuna`.** It keeps the Install ID, the choice and the client's
  state in `luna.secrets` too, which LUNA keeps in the system's keychain for each add-on, out of
  reach of the web view's clean-up. Everything else stays in the page's own storage, and is held
  in memory while the page runs. It resolves to the same client `OPA.create` gives you, and is
  plain `OPA.create` where `luna.secrets` is missing or refuses.

  ```js
  import { Luna } from './luna-sdk.js';
  const luna = await Luna.connect();
  const analytics = await OPA.createInLuna(luna, { product: 'example-mixer-panel', developer: 'example-audio', ... });
  ```
- **The system's language.** Both clients send the language the system runs in as `language`,
  two letters such as `en`: never the region and never the list of languages. Your consent text
  must say so (spec section 4.3). Switch it off with `sendLanguage: false` (JavaScript) or
  `options.sendLanguage = false` (JUCE). The installer scripts do not send it.
- **Requests carry no cookies** (`credentials: 'omit'`), no referrer, and do not follow
  redirects. Your receiver must answer the CORS preflight that `Content-Type: application/json`
  causes. A page opened from `file://` has the origin `null`.
- **Crashes.** No `error` or `unhandledrejection` handler is installed. A marker is kept in
  storage while the page is on screen and removed when it is hidden or leaves. A page that loads
  while nobody can see it (its window is covered, or the screen is locked) gets no marker until it
  comes on screen. One that goes stale becomes `crashed`. If your host closes web views without telling the page, turn this off
  with `reportCrashes: false`.
- **Do not track.** `navigator.doNotTrack` and Global Privacy Control are treated as denied.
- Call `analytics.dispose()` if your page tears itself down without leaving.

## The installer scripts

An installer is a client with `kind` set to `installer`. The scripts send one event for each call
and create the Install ID where the product's own client reads it, so an installation is counted
once.

```sh
opa-install.sh started  --product example-synth --developer example-audio --key YOUR_KEY --version 1.4.0
opa-install.sh finished --product example-synth --developer example-audio --key YOUR_KEY --version 1.4.0 --formats vst3,au
opa-install.sh failed   --product example-synth --developer example-audio --key YOUR_KEY --version 1.4.0 --reason disk_full
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File opa-install.ps1 -Action finished -Product example-synth -Developer example-audio -Key YOUR_KEY -Version 1.4.0 -Formats vst3,aax
```

- **Consent.** Under `opt_in`, which is the default, nothing is sent unless you pass
  `--consent granted` or the person has already agreed on this machine. Pass it only when the
  person chose it in your installer. The choice is stored, so the product does not ask again.
  `--consent denied` is stored too. `--consent-model notice` sends before a choice.
- **Reasons.** `--reason` takes one of your own labels (letters, digits, `_` and `-`). Anything
  else is sent as `other`, so an error message with a path in it cannot travel.
- **Never in the way.** The scripts always exit 0, send once, wait 8 seconds at most and print
  nothing unless asked (`--verbose`, `-Verbose`). There is no queue: an offline install is not
  reported.
- **Packages that run as root.** On macOS the script works for the person at the console (or
  `OPA_USER`) and hands the files to them. On Windows, run it as the original user, not as the
  administrator account that approved the install.
- `--share-across-products` matches `Sharing::acrossDeveloperProducts` in the product.

## Dev mode

For your own machines, while you build. It is off unless you ask for it, and it does three
things in every client:

- **It says what it does.** One line for each event recorded or refused, with the reason, and
  one for each send attempt with the answer.
- **It sends `channel` as `dev`**, whatever you set `channel` to, so a receiver can tell your
  own runs from everyone else's.
- **It keeps its own files.** They live in `<developer>/opa-dev` and not in `<developer>/opa`
  (in a web page, under storage keys that start `opa-dev.`). A dev build has an Install ID, a
  consent choice and a queue of its own, and it never touches those of the released product on
  the same machine.

Switch it on in code, or from outside with `OPA_DEBUG=1`, read in the same place as
`OPA_REMOTE`:

| Client | In code | From outside |
| --- | --- | --- |
| JUCE | `options.debug = true;` | `OPA_DEBUG=1` in the environment |
| JavaScript | `debug: true` | a global `OPA_DEBUG = '1'` set before the script loads |
| Shell installer | `--debug` | `OPA_DEBUG=1` in the environment |
| PowerShell installer | `-DevMode` | `OPA_DEBUG=1` in the environment |

In the JUCE client the lines go to `juce::Logger`, or to `options.onLog` when you set it. In the
JavaScript client they go to the console, or to `onLog`. The installer scripts write them to
standard error and add the batch they send. On Windows, `juce::Logger` with no logger
of your own writes to the debugger's output and not to standard error, so set `onLog` there if
you want the lines in a terminal or a file. A run looks like this:

```text
opa: dev mode. Product example-synth, install 35cfa361-7c8c-4798-82f0-0508837b6a32, consent unset under notice, remote 127.0.0.1, channel dev, files in /Users/you/Library/Application Support/example-audio/opa-dev/example-synth
opa: recorded first_run
opa: recorded launched
opa: recorded preset_loaded {"source": "factory", "preset": "Glass Pad"}
opa: recorded control_changed {"control": "cutoff"}
opa: not recorded control_changed: at most one every 60 seconds for cutoff
opa: sent 4 events to 127.0.0.1: status 202, removed from the queue
opa: consent is now denied
opa: the queue is cleared and one opt_out is left to send
opa: sent 1 event to 127.0.0.1: status 202, removed from the queue
```

Things to know:

- A line shows the remote's host and never its address, because the address holds your project
  key.
- Dev mode changes nothing about consent. Under `opt_in` a dev build still records nothing until
  you agree in it, and the lines tell you so.
- Dev mode still sends to the remote in your build. To keep your own runs out of a live project
  altogether, point `OPA_REMOTE` at the catcher in [tests/](tests) or at a project you keep for
  testing. With the same remote, your runs arrive marked `dev` and with their own Install ID.
- `allowEnvironmentOverride = false` turns `OPA_DEBUG` off along with `OPA_REMOTE`. Leave
  `debug` off in a build you ship.

## What the clients never send

- Anything except the batch of section 5: the fields of 5.2 and the props you give.
- Text you did not write. Preset names the person made, file names, paths, project or track
  names, typed text and raw error messages have no way in: text is a `Label`, a list entry or a
  placeholder.
- A name, an email, an account, a machine name, a hardware identifier or a licence key. The
  Install ID is sixteen random bytes and is derived from nothing.
- Audio, MIDI, crash dumps or stack traces.
- The `juce::Analytics` user ID and user properties.
- Cookies. The clients set none and send none.
- The person's language settings (beyond the two letters of `language`) and the host program's
  name in request headers. The JUCE client
  and the installer scripts send a fixed `User-Agent` and a fixed `Accept-Language`. A web view
  still sends its own `User-Agent`, which a page cannot change.
- Anything to an address other than your remote, anything at all while the switch is off (apart
  from the one `opt_out`), anything under `opt_in` before the person agrees, anything while
  `DO_NOT_TRACK=1` is set, and anything after a `410`.

Every request does reach your receiver from an IP address, as any request does. Rule R1 says the
receiver must not store it.

## Describing your events: the apa folder

The clients send event names, prop keys and values; a dashboard can count them but cannot say
what `sequence_exported` or `steps` means. Spec section 6.3 lets you say it in an `apa` folder of
plain JSON in a public repository. The clients never read or send the folder: it sits beside your
product, and your receiver or dashboard reads it.

Describe the same strings you pass to the client:

| In your code | In `apa/apa.json` |
|---|---|
| `analytics.track ("sequence_exported", ...)` | an entry under `events`, keyed `sequence_exported` |
| `opa::Props().number ("steps", 16)` | an entry under `props`, keyed `steps`, `"type": "number"` |
| `analytics.controlChanged ("cutoff", 1200.0)` | a label for `cutoff` in the `values` of the `control` prop |
| `analytics.panelOpened ("sounds")` | a label for `sounds` in the `values` of the `panel` prop |
| `analytics.linkOpened ("manual")` | a label for `manual` in the `values` of the `link` prop |
| an `opa::Allowed` list or the JavaScript `labels` option | the same strings as `values`, with a label each |
| `channel` in the options | a label under `channels` |

```json
{
  "spec": "0.1",
  "products": { "example-synth": { "name": "Example Synth" } },
  "events": {
    "sequence_exported": {
      "label": "Sequence exported",
      "description": "The person exported the step sequence as MIDI.",
      "props": { "steps": {}, "swing": {} }
    }
  },
  "props": {
    "steps": { "label": "Steps", "type": "number", "summary": "breakdown" },
    "swing": { "label": "Swing", "type": "boolean", "values": { "true": "On", "false": "Off" } },
    "control": { "label": "Control", "type": "string", "values": { "cutoff": "Filter cutoff" } }
  }
}
```

- Start from the template repository, [sournd/apa-template](https://github.com/sournd/apa-template):
  press **Use this template**, keep the copy public, and edit `apa/apa.json`. The folder can also
  go at the root of your product's own repository if that is public.
- Check it against [`schema/apa.schema.json`](../schema/apa.schema.json) (parts against
  [`schema/apa-part.schema.json`](../schema/apa-part.schema.json)). Any JSON Schema 2020-12
  validator will do; the full example is in [examples/apa](../examples/apa/).
- Point your receiver at the repository. On the hosted receiver, open the project's **Settings**,
  paste the repository address under **Event descriptions** and press **Save and read**; add
  `/tree/<branch>` to read a branch other than the default. It reads the folder again every hour,
  and lists any problem by file and field.
- The folder can also carry your product's `icon` and up to six `images` (screenshots with alt
  text), and a `developer` section (name, about, website, logo, accent colour, links) for your
  team's public page. Pictures are PNG, JPEG or WebP, never SVG; screenshots show the product,
  never a person's own project or files.
- The folder only describes. An event it leaves out is still stored and shown under its own name,
  so it can grow with your product. Once you have shipped an event name, keep it: rename the
  label in the folder instead.

## What you still decide

- **The consent model.** The kit defaults to `opt_in`. Whether `notice` is lawful depends on
  where you and the people using your product are. The standard does not give legal advice.
- **The queue cap.** 500 events by default (`queueCap`). Raise it if your product is used
  offline for long stretches.
- **One choice for each product, or one for all of yours.** By default each product keeps its
  own Install ID and consent choice. `Sharing::acrossDeveloperProducts` (`sharing: 'developer'`
  in JavaScript, `--share-across-products` in the installer) shares both across your products
  on one machine: one switch turns everything off, and one person is one install in your
  numbers. Pick one before you ship, and use the same setting in the product and its installer.
- **For an add-on that is a web page: whether to wait for the first use.** The client waits by
  default, so each installation is counted once in a host whose web view wipes storage, and an
  add-on nobody touches is not counted. `waitForInteraction: false` turns that off. See the
  JavaScript client above.
- **Whether to send the system's language.** On by default, two letters. If you leave it on, your
  consent text has to mention it.
- **The `developer` folder name.** It keeps your files apart from every other developer's. Choose
  it once and do not change it: a new name is a new Install ID.
- **Your privacy policy and the settings page.** The clients give you the Install ID and the
  remote's host name. The switch, the copy button and the link are yours to build.

## What is tested and what is not

Run the tests with Node 20 or later:

```sh
cd kit/tests && npm install
cmake -S juce -B juce/build -DOPA_JUCE_PATH=/path/to/JUCE && cmake --build juce/build
npm test
```

`node catcher.mjs 8787` starts the catcher by itself. Point a build at it with
`OPA_REMOTE=http://127.0.0.1:8787/in/ok` and it prints every batch and whether it matches the
schema.

Tested, on macOS with JUCE 8.0.15, Node 24 and Chrome: the JUCE client, the JavaScript client
(with stubs, with real `fetch`, and in a page loaded from `file://`) and the shell script under
`sh` and `dash`.

Tested, on Windows 11 with JUCE 8.0.9, the Microsoft compiler (Visual Studio 2022 build tools)
and Node 26: the JUCE client, the JavaScript client (with stubs and with real `fetch`) and the
PowerShell script under Windows PowerShell 5.1, `-DevMode` included. The same tests run on both
systems. The shell script's tests are skipped on Windows and the PowerShell script's everywhere
else.

Every batch in the tests is checked against
[schema/batch.schema.json](../schema/batch.schema.json).

The JavaScript client has also run inside LUNA 3.1.2 on Windows 11, in a throwaway add-on, by
hand and not as part of the suite. What we saw there:

- Its batches are valid and arrive with `Accept-Language: en`, no cookie and no referrer. The
  user agent is LUNA's own (`LUNA/3.1.2.4699`), which a page cannot change.
- The Install ID, the choice and the queue survive LUNA being closed and opened again. Events
  that could not be sent in one run went out in the next.
- Closing the add-on's window hides the page and does not end it. Opening it again shows the
  same page.
- When LUNA quits, the page gets `beforeunload`, `visibilitychange` and `pagehide`, so a normal
  quit is not reported as a crash.
- When LUNA itself is killed, the web view outlives it for a moment and the page still sees an
  ordinary hide, so that is not reported as a crash either. `crashed` from an add-on there means
  the page's own process died: we killed that process, and the next start reported one crash,
  with its seconds and its stage.

It has run inside LUNA 3.1.2 on macOS too, where the web view is Apple's WebKit, the same way.
What we saw there:

- Its batches are valid, with `os` set to `macos`, `Accept-Language: en`, no cookie, no referrer
  and LUNA's own user agent.
- **What the page stores is wiped until the person has clicked in it once.** In 6 loads out of 8,
  everything in `localStorage` was gone about five seconds after the page loaded, with no call from
  the page and no `storage` event. A bare page with no client in it lost its data the same way, so
  this is the web view and not the client. After one real click in the add-on's window the data
  stayed: the same Install ID and choice through eight more starts of LUNA. We take this to be
  WebKit's tracking prevention. We have not confirmed that, and we do not know how long one click
  lasts.
- What that means: until the first click, the client makes a new Install ID at each start and
  sends `first_run` each time. Under `opt_in` nothing is sent before the person agrees, and
  agreeing is a click, so the default is safe. Under `notice`, an add-on that is opened and never
  clicked is counted as a new installation every time, unless the client waits for the first use
  (the default since then).
- Waiting for the first use, in a fresh add-on nobody had clicked in: no Install ID and no
  request while the web view wiped the page's storage, one Install ID at the first click, and the
  same Install ID at the next start of LUNA, with `first_run` sent once.
- When LUNA quits, the page gets `pagehide`, `visibilitychange` and `unload`, so a normal quit is
  not reported as a crash. Requests a page sends at that moment do not arrive.
- A page is hidden while its window is covered or the screen is locked. Of four hidden pages, three
  were told when LUNA quit and one, open for a minute, was told nothing. The client used to mark a
  page that loaded hidden, so that quit was reported as a crash. It no longer marks a page until
  it is on screen, and we ran that again inside LUNA.
- When LUNA is killed with the add-on's page on screen, the next start reports one `crashed`.
  When only the page's own process is killed, LUNA loads the page again at once; that crash is
  reported at the next start after 90 seconds, because until then the marker could still belong
  to a page that is running.
- `OPA.createInLuna`: with the page's own storage emptied, the next start found the Install ID
  in `luna.secrets` (the system keychain), sent `launched` and no second `first_run`. No
  keychain prompt appeared.

The JUCE client has also run inside REAPER 7.79 on macOS, in a throwaway VST3 effect, by hand: one
valid batch accepted with `host` set to `reaper`, and a clean `closed` when the effect was removed.

In Audacity 4.0.2 on macOS, the same plugin was loaded during Audacity's plugin check, in a
separate process (`audacity --register-audio-plugin ...`) that lived for a few milliseconds. The
client recorded `first_run`, `launched`, `opened` and `closed` and kept them in its queue, to be
sent at the next real use. Under `opt_in`, the default, nothing is recorded before the person
agrees, so a scan sends nothing. Under `notice`, a host's plugin check counts as a first run and
a launch. `describeHost` does not recognise Audacity, so `host` is left empty there.

On Linux (Ubuntu 22.04 in Docker, arm64, g++ 11, JUCE 8.0.15) the JUCE test program builds with
no warnings and runs by hand. The test suite itself has not run there yet: it needs Node, and
none was at hand.

The PowerShell script has run under PowerShell 7.4 (on Linux, in Docker): it parses, writes the
Install ID file, keeps it across runs and prints its batch in dev mode. Not yet against a
receiver, and not on Windows under PowerShell 7.

Not yet tested:

- The test suite on Linux (needs Node there).
- The JUCE client on iOS and Android, with JUCE 7, and in a host on Windows or Linux.
- The PowerShell script under PowerShell 7 on Windows, and from inside a real installer such as
  Inno Setup.
- The shell script as root inside a real macOS package.
- The JavaScript client inside any other host's web view.

## Licence

Apache License 2.0, like the schemas. See [LICENSE-APACHE-2.0](../LICENSE-APACHE-2.0). If you ship the kit, keep the [NOTICE](../NOTICE) with your other third-party credits.
