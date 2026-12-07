# Open Plugin Analytics: the specification

Version 0.1 (draft)

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as in RFC 2119.

## 1. What this is

A small, open standard for anonymous usage analytics in audio plugins and in add-ons that run
inside a host application. It defines:

- what the person using the product is promised (section 3),
- one wire format, sent to a **remote** that the developer chooses and runs (sections 4 to 6),
- how a developer describes their own events, so dashboards can explain them (section 6.3),
- how a client, a receiver and a host must behave (sections 7 to 9).

There is no central server. Every developer chooses where their products send: a receiver they
run themselves, or a hosted receiver they have picked. Either way the data is the developer's,
and the promises of section 3 are theirs to keep.

## 2. Roles and words

| Word | Meaning |
|---|---|
| **Product** | A plugin, an add-on or a standalone app that sends events. |
| **Developer** | Whoever ships the product and chooses the remote. |
| **Person** | Whoever is using the product. The standard exists to protect them. |
| **Client** | The code inside the product that queues and sends events. |
| **Remote** | One HTTPS URL, set by the developer, that receives events. |
| **Receiver** | The server behind the remote, run by the developer or by a service acting for them. |
| **Host** | The application a product runs inside: a DAW, or an app with add-ons. |
| **Install ID** | A random identifier for one installation. It maps to nothing. |

## 3. The promises

These are the reason the standard exists. A product that breaks one of them does not conform,
whatever else it gets right.

**P1. Anonymous.** No event, in any field, carries personal data. That means no name, email,
account or user name, machine name, IP address, hardware serial, file path, or the name of a
project, session, track or file. The address a request arrives from is not part of an event; what
a receiver may keep of it is set by rule R1, and the person is told before anything is sent.

**P2. Ours, never theirs.** A text value may travel only if the developer wrote it: a factory
preset name, a parameter ID, a fixed label, one of the developer's own error sentences. Anything
the person typed, named, recorded or loaded MUST NOT travel. When a value might be theirs, the
client sends a placeholder (`user`, `other` or `unlisted`) in its place.

**P3. No content.** No audio, no MIDI, no lyrics, no text the person wrote.

**P4. The switch.** The product's own interface has a switch for analytics. Turning it off stops
all sending at once, deletes everything queued and unsent, and sends one last `opt_out` event so
the developer can honour it on the server. Nothing is sent after that.

**P5. Nothing hidden.** Beside the switch, the product shows the Install ID (with a way to copy
it), the host name of the remote, and a link to the developer's privacy policy.

**P6. Erasure.** The person can quote their Install ID to the developer and have every event
from it deleted.

**P7. Never in the way.** Analytics never runs on the audio thread, never blocks the interface,
and fails silently. A dead network or a dead remote changes nothing the person can see or hear.

## 4. Consent

### 4.1 States

A client holds one of three states, stored on the device:

| State | Meaning |
|---|---|
| `unset` | The person has not chosen yet. |
| `granted` | The person agreed, or acknowledged the notice and left analytics on. |
| `denied` | The person turned analytics off. |

### 4.2 Models

The developer declares one consent model, and the remote publishes it (section 6):

- **`opt_in`**: nothing is sent while the state is `unset`. Events start only after `granted`.
- **`notice`**: the product shows a notice on first run that says what is collected, links the
  privacy policy and offers the switch. Events MAY be sent while the state is `unset`.

Which model is lawful depends on where the developer and the person are. This standard does
not give legal advice. A host or a store MAY require `opt_in`.

### 4.3 Rules

- While `denied`, a client MUST NOT send anything except the single `opt_out` of promise P4.
- Moving from `denied` to `granted` sends one `opt_in` event, then sending resumes.
- A client SHOULD treat the environment variable `DO_NOT_TRACK=1` as `denied`.
- When a host supplies a consent state (section 9), `denied` from the host MUST win.
- A developer MAY share one consent choice and one Install ID across their own products on a
  machine. Two developers MUST NOT share either.
- When the remote stores the country a request came from (rule R1), the notice or the question
  the person sees MUST say so.
- When the remote stores the IP address of requests (rule R1), the client MUST use `opt_in`, and
  the question MUST say that the IP address is kept and who may receive it.
- When a client sends `language`, the notice or the question the person sees MUST say so.

## 5. The wire format

### 5.1 Sending

```
POST <remote>
Content-Type: application/json
```

```json
{
  "spec": "0.1",
  "context": {
    "product": "example-synth",
    "kind": "plugin",
    "version": "1.4.0",
    "install_id": "3f2f5f3e-8d19-4d3e-9c1a-2f6a1b7c9d0e",
    "os": "macos",
    "os_version": "macOS 15.2",
    "language": "en",
    "host": "reaper",
    "host_version": "7.30",
    "format": "vst3",
    "channel": "direct"
  },
  "events": [
    { "event": "launched", "ts": 1764844800 },
    { "event": "preset_loaded", "ts": 1764844861, "props": { "preset": "Glass Pad", "source": "factory" } }
  ]
}
```

`context` holds the fields that are the same for every event in the batch. Any context field
MAY also appear on a single event, where it replaces the context value for that event. This
covers events queued under an older version and sent after an update.

### 5.2 Fields

| Field | Required | Rules |
|---|---|---|
| `spec` | yes | The spec version the client follows, `major.minor`. |
| `product` | yes | The developer's slug for the product: `^[a-z0-9][a-z0-9-]{0,63}$`. |
| `install_id` | yes | A random version 4 UUID (section 5.4). |
| `event` | yes | `^[a-z][a-z0-9_]{0,63}$`. Section 5.5 reserves some names. |
| `ts` | yes | Unix time in seconds when the event happened, not when it was sent. |
| `kind` | no | `plugin`, `addon`, `app` or `installer`. |
| `version` | no | The product's version, up to 32 characters. |
| `os` | no | `macos`, `windows`, `linux`, `ios` or `android`. |
| `os_version` | no | A version string only, up to 64 characters. |
| `language` | no | The language the system runs in, as a two-letter ISO 639-1 code in lowercase (`^[a-z]{2}$`). Only the system's main language: never the region, never the list of languages. |
| `host` | no | A lowercase slug for the host application, or `standalone`. |
| `host_version` | no | The host's own version string, up to 64 characters. |
| `format` | no | `vst3`, `au`, `aax`, `clap`, `lv2`, `standalone` or `addon`. |
| `channel` | no | Where this build was downloaded from, as a slug the developer chooses. It describes the build, never the person. |
| `props` | no | Event detail (section 5.3). |

A client MUST NOT add other top-level fields. Everything else goes in `props`.

### 5.3 Props

- A flat object. Values are strings, numbers or booleans. No nesting, no arrays, no null.
- At most 20 keys per event. `config_snapshot` MAY carry up to 120.
- Keys match `^[a-z][a-z0-9_]{0,63}$`. String values are at most 256 characters.
- Promises P1 to P3 apply to every key and every value.

### 5.4 The Install ID

- Generated on the device, at random, on first run. A version 4 UUID.
- MUST NOT be derived from hardware, an account, a licence key or anything else that
  identifies a person or a machine.
- MUST NOT be linked to an account or a licence on the server without separate, explicit
  consent that says the link is being made.
- Stays the same across updates. A reinstall MAY produce a new one.

### 5.5 Reserved events

A client MAY send any event name. These names are reserved: when a client sends one, it MUST
mean this, and it MUST carry the listed props. Props marked optional MAY be left out.

**Running and using**

| Event | Meaning | Props |
|---|---|---|
| `launched` | The product started. Once per process. | none |
| `first_run` | The first launch of this installation. | none |
| `upgraded` | The first launch after an update. | `from` (the old version) |
| `opened` | The product's window opened. | none |
| `closed` | The product's window closed. | `seconds` |
| `panel_opened` | A named panel or page opened. | `panel` |
| `panel_closed` | The same panel closed. | `panel`, `seconds` |
| `control_changed` | The person moved a control by hand. Automation and preset recalls do not count. | `control`, and optionally `value` (a number: where the person left the control, in its own units; a switch as 0 or 1, a choice as its position) |
| `preset_loaded` | A preset loaded successfully. | `source` (`factory` or `user`), and `preset` only when `source` is `factory` |
| `error_shown` | The product showed the person an error. | `reason` (one of the developer's own fixed strings, or `other`) |
| `link_opened` | The person opened a link the product shows, such as its manual, store page or community. | `link` (one of the developer's own fixed labels, such as `manual` or `store`, or `other`) |
| `config_snapshot` | How the product is set right now. At most once an hour. | the developer's own keys |
| `audio_context` | The audio setup changed. | `sample_rate`, `block_size`, `channels` |
| `opt_out` | The person turned analytics off. The last event. | none |
| `opt_in` | The person turned analytics back on. | none |

**Stability**

| Event | Meaning | Props |
|---|---|---|
| `crashed` | The run before this one ended without a clean exit. Sent at the next launch (rule C9). It says the process died, not that this product caused it. | `seconds` (how long that run lasted), `reason` (a signal or exception name, one of the developer's own labels, or `unknown`); optional `stage` (the developer's label for what the product was last doing) and `report_id` (section 5.8) |
| `hang_detected` | The interface stopped answering for longer than the developer's threshold, then recovered. | `seconds` |
| `perf_sample` | A reading of the product's own load. At most once an hour. | `cpu_pct`; optional `xruns` |

**Licences and trials**

| Event | Meaning | Props |
|---|---|---|
| `trial_started` | A trial began on this installation. | optional `days` |
| `trial_ended` | A trial finished. | `reason` (`expired`, `activated` or `other`) |
| `license_activated` | A licence was accepted on this installation. | optional `edition`, and `provider` (the developer's slug for the licensing system, such as `ilok`, `moonbase`, `keygen` or `own`) |
| `license_deactivated` | A licence was removed from this installation. | none |
| `license_failed` | A licence check or an activation failed. | `reason` (one of the developer's own fixed strings, or `other`) |

No licence event carries the licence key, any value derived from it, an account, an order, an
email address, or a dongle or machine identifier (promise P1, section 5.4).

**Installing and updating**

| Event | Meaning | Props |
|---|---|---|
| `install_started` | An installer began. | none |
| `install_finished` | An installer completed. | `formats` (what was installed, as one comma-separated string such as `vst3,au`); optional `seconds` |
| `install_failed` | An installer stopped with an error. | `reason` (one of the developer's own fixed strings, or `other`) |
| `uninstalled` | The product's own uninstaller removed it. | none |
| `update_offered` | The product told the person an update exists. | `to` (the new version) |
| `update_accepted` | The person chose to get the update. | `to` |

An installer or a download manager is a client like any other, with `kind` set to `installer`.
Section 4 applies to it in full: under `opt_in` it sends nothing until the person has agreed.
It SHOULD create the Install ID that the product then uses, so an installation is counted once.

Once a developer has shipped an event name, they SHOULD NOT rename it or change what it means.
A series is only useful if it stays comparable across releases.

### 5.6 Limits

- At most 25 events per request.
- At most 64 KB per request body.

### 5.7 Responses

| Status | Meaning | The client then |
|---|---|---|
| `202` with `{"accepted": n}` | Stored. | removes those events from its queue |
| `400` or `422` | The batch is malformed. | drops the batch and does not retry it |
| `410` | This remote is retired. | stops sending for good and clears its queue |
| `429` | Too many requests. | keeps the batch and tries again at its next scheduled send |
| anything else, or no answer | A temporary failure. | keeps the batch and tries again at its next scheduled send |

### 5.8 What stays out of a batch

- **Crash dumps and stack traces.** They can hold file paths, user names and pieces of memory,
  so they MUST NOT travel in an event. A developer who collects them does so with a crash
  reporting tool, under that tool's own consent. The `crashed` event MAY carry `report_id`, the
  identifier that tool gave the report, so the two can be read side by side.
- **Purchases, accounts and licence records.** These live on the developer's own servers or with
  their licensing provider. They are not events, and rule R6 forbids joining them to an
  Install ID without separate consent.
- **Addresses.** A link is named by the developer's own label, never by its address. An address
  can carry a campaign code, a person's name or an account, and one the person typed or pasted is
  theirs (promise P1). `link_opened` carries the label alone.

## 6. The remote

### 6.1 Setting it

The developer sets the remote: one HTTPS URL, fixed in the build or in the product's own
configuration. A client MUST NOT send to any other address, and MUST NOT accept a remote from
the network.

A client SHOULD accept a test override (an environment variable or a debug setting) so a
developer can point a build at a local receiver. A remote on `localhost`, `127.0.0.1` or `[::1]`
MAY use plain HTTP. Every other remote MUST use HTTPS.

### 6.2 Describing it

A receiver MUST answer `GET <remote>` with a JSON description of who is listening:

```json
{
  "spec": "0.1",
  "operator": "Example Audio Ltd",
  "privacy_url": "https://example.com/privacy",
  "erasure_contact": "privacy@example.com",
  "consent_model": "notice",
  "retention_days": 365,
  "stores_ip": false,
  "stores_country": false
}
```

A product, a host or the person can read this to see where events go and on what terms.
`stores_ip` says whether the receiver keeps the IP address of requests (rule R1). A receiver that
keeps it MUST publish `true` for that remote, and a client reading `true` MUST NOT use `notice`.

`stores_country` is optional, and leaving it out means `false`. A receiver that keeps the
country a request came from (rule R1) MUST publish it as `true`.

### 6.3 Describing the events: the `apa` folder

Events and props are named by the developer, so a dashboard can show `voice_added` but cannot
say what it means. A developer MAY publish a folder named `apa` that says, in plain JSON, what
their product's events and props are, so that a receiver or a dashboard can label them and
explain them to whoever reads the figures. The same folder MAY say who the developer is and
carry a product's icon and pictures, so a receiver can show them beside the figures and on any
public page it offers.

**Where it lives.** The folder sits at the root of a public repository whose files can be read
over HTTPS without signing in. It does not have to be the product's own repository: a
developer MAY keep a public repository that holds only this folder, and one folder MAY describe
several products. How a receiver is pointed at the repository is up to the receiver.

**What is in it.** JSON and pictures, and no code of any kind:

| File | Required | Contents |
|---|---|---|
| `apa/apa.json` | yes | The manifest: the spec version, the products or the developer described, and any of the sections below. |
| `apa/<name>.json` | no | A part: more `groups`, `events`, `props` or `channels`, listed in the manifest's `parts` or in one product's `parts`. |
| `apa/<name>.png`, `.jpg`, `.jpeg` or `.webp`, also under `apa/images/` | no | A picture the manifest names: a product's `icon` or `images`, or the developer's `logo`. |

A part's name matches `^[a-z0-9][a-z0-9_-]{0,63}\.json$`, and a picture's path within the folder
matches `^(images/)?[a-z0-9][a-z0-9_-]{0,63}\.(png|jpg|jpeg|webp)$`. A reader fetches the
manifest, then each part and each picture it names, and nothing else, so the folder can be read
without listing a directory.

**The manifest.**

```json
{
  "spec": "0.1",
  "products": {
    "example-synth": {
      "name": "Example Synth",
      "description": "A two-oscillator synth with a step sequencer.",
      "url": "https://example.com/synth",
      "icon": "icon.png",
      "images": [{ "file": "images/main.png", "alt": "The main page, with the sequencer open." }]
    }
  },
  "developer": {
    "name": "Example Audio",
    "about": "Small instruments with big sequencers.",
    "url": "https://example.com",
    "logo": "logo.png",
    "accent": "#2563EB",
    "links": { "github": "https://github.com/example-audio", "youtube": "https://youtube.com/@example-audio" }
  },
  "groups": {
    "sound": { "label": "Sound", "description": "Building and changing the sound." }
  },
  "events": {
    "voice_added": {
      "label": "Voice added",
      "description": "The person added an oscillator voice to the patch.",
      "group": "sound",
      "props": { "waveform": {}, "voices": { "description": "Voices in the patch after this one." } }
    }
  },
  "props": {
    "waveform": {
      "label": "Waveform",
      "type": "string",
      "values": { "saw": "Saw", "square": "Square", "other": "Something else" }
    },
    "voices": { "label": "Voices", "type": "number", "summary": "average" }
  },
  "channels": { "direct": "Direct download" },
  "parts": ["controls.json"]
}
```

| Field | Required | Rules |
|---|---|---|
| `spec` | yes | The spec version the folder follows, `major.minor`. |
| `products` | yes, unless `developer` is there | One entry for each `product` slug the folder describes (section 5.2), with `name` (required), `description`, `url` (HTTPS), `icon` (a picture), `images` (at most 6, each with `file`, `alt` (required), `caption` and `hotspots`) and `parts` (part files that describe this product only). |
| `developer` | no | Who makes the products: `name` (required), `about` (at most 280 characters), `url` (HTTPS), `logo` (a picture), `accent` (a colour, `#RRGGBB`) and `links` (at most 20 HTTPS addresses, keyed by a slug such as `github`, `youtube`, `instagram`, `x`, `bluesky`, `discord`, `soundcloud` or `bandcamp`). A folder that holds only `developer` describes a developer and no products. |
| `groups` | no | Sections a dashboard can sort events into. Each has `label` (required) and `description`. |
| `events` | no | One entry for each event name. Each has `label` (required), `description`, `group` (a key of `groups`), `props`, `since` (the product version that first sent it) and `deprecated` (`true` once the product no longer sends it). |
| `props` | no | One entry for each prop key, shared by every event that carries it. Each has `label` (required), `description`, `type` (`string`, `number` or `boolean`), `unit`, `values`, `summary` and `control`. |
| `channels` | no | A label for each `channel` slug the products use. |
| `parts` | no | The part files that describe every product in the folder. At most 20 parts across the folder, counting each product's `parts`. |

An event's `props` is an object whose keys are the prop keys that event carries. Each value is
a prop entry with every field optional, laid over the shared entry of the same key in `props`:
`{}` takes the shared entry as it is.

A prop's `values` gives a label to each value the prop can take, keyed by the value as it is
sent (`"true"` and `"false"` for booleans, and numbers written as in the batch). A prop's
`summary` says how a dashboard should sum it up: `breakdown` (a count for each value, the
default for strings and booleans), `sum`, `average` or `range` (the default for numbers).
`unit` is a short label such as `seconds`, `ms`, `percent`, `hz` or `db`.

A prop that holds the setting of a control, such as a key of `config_snapshot`, MAY name that
control with `control`: its `control` ID as `control_changed` sends it (at most 64 characters).
A dashboard can then show where people leave a control as well as how they move it, even when
the snapshot uses a shorter key, as in `{ "sub_g": { "label": "Sub gain", "control": "sub_gain" } }`.
A prop whose key is the control ID itself needs no `control`.

**One folder, several products.** Groups, events, props and channels in the manifest and in the
manifest's `parts` describe every product in the folder. A part listed in a product's `parts`
describes that product only, so two products that send the same event name with different
meanings can share one folder. A reader describing one product reads the manifest, the
manifest's parts and that product's parts together, and the rules below (a key defined twice,
the group an event names) apply to that set. The same part MUST NOT be listed twice anywhere in
the manifest.

**Reserved events and props.** An entry MAY describe a reserved event (section 5.5) or its
props, to label values the developer chose: the `control` IDs of `control_changed`, the panels
of `panel_opened`, the labels of `link_opened`, the reasons of `error_shown`, or the keys of
`config_snapshot`. It MUST NOT give a reserved event or prop a different meaning; a reader MAY
keep its own label for them.

**Pictures.** PNG, JPEG or WebP, judged by their bytes and not their names; never SVG, never
animated. An `icon` or a `logo` is square, at least 128 by 128 pixels and at most 256 KB. Each
of a product's `images` is at most 2 MB and 4,096 pixels on its longer side; its `alt` (at most
125 characters) says what it shows and its `caption` (at most 140) MAY say more. Pictures are
public like the rest of the folder: a screenshot shows the product, never a person's own
project, files, names or account (promise P1).

**Hotspots.** A product's picture MAY carry `hotspots`: the parts of the product a person can
touch, drawn over the picture, so a dashboard can show the product as people see it and let
whoever reads the figures click a knob to see that knob's figures. Each hotspot is a box: `x`
and `y` (its top-left corner) and `w` and `h` (its size), each a fraction of the picture's width
or height from 0 to 1, so the box fits the picture at any size. `shape` is `rect` (the default)
or `ellipse` (the ellipse inside the box, for a knob). It names what it is with exactly one of
`control` (a `control` ID of `control_changed`, or, for a product whose control IDs are open-ended, a prefix ending in `*` that matches every ID it starts, such as `Macro: *`), `panel` (a panel of `panel_opened`), `link`
(a label of `link_opened`) or `event` (any event name the product sends, for a switch or key that
is not a parameter; with `prop` and `value` together it counts only the events where that prop
was sent with that value, such as `view_mode_changed` with `mode` `simple`), and MAY carry its own
`label`. At most 200 on one picture. Hotspots
are data, not code: a reader draws them itself and clips any part of a box that leaves the
picture.

```json
"images": [{
  "file": "images/main.png",
  "alt": "The main page, with the sequencer open.",
  "hotspots": [
    { "control": "filter_cutoff", "shape": "ellipse", "x": 0.42, "y": 0.18, "w": 0.08, "h": 0.12 },
    { "panel": "sequencer", "x": 0.04, "y": 0.62, "w": 0.92, "h": 0.32 },
    { "event": "view_changed", "prop": "view", "value": "simple", "x": 0.70, "y": 0.02, "w": 0.10, "h": 0.05 }
  ]
}]
```

A reader MUST check each picture's type from its bytes, SHOULD draw it again (which drops any
hidden data) and serve its own copy, so that people looking at it never load it from the
repository. A picture that fails is left out and reported; it does not stop the rest of the
folder from being used.

**Limits.** The manifest and each part are at most 256 KB of UTF-8. Across the folder: at most
1,000 events, 2,000 props, 100 groups and 500 values for one prop. Labels are at most 64
characters and descriptions at most 500, as plain text. A key defined in two files is an error,
and an event's `group` MUST be a group defined somewhere in the folder.

**Rules.**

- The folder describes; it never decides. A receiver MUST NOT reject, drop or alter an event
  because the folder does not describe it, and an event or value the folder leaves out is shown
  under its own name.
- A reader MUST treat every string in the folder as plain text: never as markup, never as a
  link other than a product's or the developer's `url` and the developer's `links`, never as
  something to run.
- A reader MUST validate the folder against `schema/apa.schema.json` (and each part against
  `schema/apa-part.schema.json`) and use none of it when any JSON file fails (pictures follow
  their own rule above). It SHOULD say which file
  and which field were wrong.
- A reader SHOULD keep the last folder that passed, and read the repository again no more than
  once an hour unless the developer asks.
- The folder is public. Promises P1 to P3 apply to it as they do to events: a value it lists
  must be one the developer shipped.

## 7. Client behaviour

**C1.** A client MUST NOT do network or file work on the audio thread, and MUST NOT make the
interface wait for a send.

**C2.** A client MUST keep unsent events in a local queue that survives a restart, so an
offline session loses nothing.

**C3.** A client SHOULD send in batches: about 20 seconds after launch, then hourly, and
whenever 20 events are waiting. It SHOULD NOT send once per event.

**C4.** The queue MUST have a cap (500 events or more is suggested). When full, the oldest
events are dropped first.

**C5.** A client SHOULD hold events that arrive in bursts (a control being ridden, a window
being dragged) to one per event and key per minute, so a burst cannot push rarer events out of
the queue.

**C6.** A client MUST report an outcome only after checking it. `preset_loaded` means the load
succeeded.

**C7.** Turning the switch off MUST follow promise P4 exactly: purge, one `opt_out`, silence.

**C8.** A client MUST NOT send a value it cannot show to be the developer's own (promise P2).

**C9.** A client that runs inside a host MUST NOT install a crash handler, a signal handler or
an exception filter for the whole process: the process belongs to the host. To report
`crashed`, a client sets a marker when it starts, clears it on a clean exit, and looks for a
marker left behind at the next launch. In an add-on that is a web page, the marker is kept only
while the page is on screen, so `crashed` there means the page ended while the person could see
it without being hidden or left first.

## 8. Receiver behaviour

**R1.** A receiver MUST NOT store the IP address of a request with its events, unless it
publishes `stores_ip` as `true` for that remote (section 6.2) and the product asks first
(`opt_in`, section 4.3). A stored address is personal data: it is kept with the events it came
with and goes with them under R3, R4 and R5. Using the address for a moment to limit request
rates is allowed either way.

A receiver MAY also read the country from the address as the request arrives, and store that
country with the events as a two-letter ISO 3166-1 code. It MUST then publish `stores_country` as
`true` (section 6.2), and, unless it keeps the address under the paragraph above, discard the
address at once and store nothing finer than the country.

**R2.** A receiver MUST reject a request that breaks section 5 with `400` or `422`, and SHOULD
say which field was wrong.

**R3.** A receiver MUST delete raw events once they are older than the `retention_days` it
publishes. Totals with no Install ID in them MAY be kept.

**R4.** On `opt_out`, a receiver MUST stop using that Install ID's events for anything new, and
MUST either delete them or mark them as withdrawn. On `opt_in` it MAY resume.

**R5.** A receiver MUST be able to delete every event for one Install ID on request (promise
P6), including any copy it has passed to another system.

**R6.** A receiver MUST NOT join an Install ID to an account, a licence or an order without the
consent described in section 5.4.

**R7.** A receiver SHOULD limit request rates and SHOULD NOT require a secret from the client.
A secret shipped inside a product is not a secret.

**R8.** A developer MAY publish what they collect as open data. Published figures MUST be
counts only, MUST leave out installs that opted out, and SHOULD be rounded or delayed so that
no single install can be picked out.

## 9. Host behaviour

A host is an application that runs other people's products: a DAW that loads plugins, or an
app with an add-on system. A host does not need to do anything for this standard to work. A
host that wants to help SHOULD offer the following, and a product running in such a host MUST
use it.

**H1. One consent switch.** The host asks the person once, and tells each product the answer:
`unset`, `granted` or `denied`. The host MAY also offer a switch for each product.

**H2. An Install ID for each developer.** The host gives each developer's products a stable,
random identifier that is different for every developer, so no two developers can match up
the same person.

**H3. A place to look.** The host lists, for each installed product, the remote's host name and
the description from section 6.2, so the person can see what is sent where without opening
each product.

**H4. Hands off.** A host MUST NOT read, redirect or copy a product's events, and MUST NOT
attach its own identifiers to them.

## 10. Conformance

A product conforms when its client meets every MUST in sections 3 to 7. A receiver conforms
when it meets every MUST in sections 5, 6 and 8. A host conforms when it meets H4, and offers
H1 to H3 if it claims host support. An `apa` folder conforms when every file in it passes its
schema and meets section 6.3.

A developer who says a product "follows Open Plugin Analytics" is making the promises of
section 3 to the people who use it.

## 11. Versions

The spec uses `major.minor`. A minor version only adds optional fields, reserved events or
SHOULD-level advice. A change that could break a conforming client or receiver is a new major
version. A receiver SHOULD accept every minor version of the major versions it supports.

## 12. Licence

This text is licensed under Creative Commons Attribution 4.0 International (CC BY 4.0). Credit
"Open Plugin Analytics by sOURnd" and link to
https://github.com/sournd/open-plugin-analytics.
