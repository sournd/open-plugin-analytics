# Open Plugin Analytics

An open standard for anonymous usage analytics in audio plugins and host add-ons.

Status: **draft 0.1**. Comments and issues are welcome.

## Overview

The standard defines a JSON wire format, the consent states a product must implement, and the
rules for three roles: the client in the product, the receiver that stores events, and the host
the product runs in. It is meant to answer the usual product questions (which versions are
installed, which hosts and formats are in use, which features are used, where crashes happen)
without collecting anything that identifies a person or their work.

A conforming product meets these constraints (spec section 3, promises P1 to P7):

- **Single remote.** The developer configures one receiver URL at build time. The client sends
  to that URL only, does not follow redirects, and cannot be repointed by the network. The
  receiver can be self-hosted or a hosted service the developer chooses.
- **No personal data or content.** Events carry no names, email addresses, file or session
  names, audio, MIDI or IP addresses. Free-text values are limited to strings the developer
  shipped, such as factory preset names, parameter IDs and the product's own error messages.
- **User switch.** The product's settings include an analytics switch. Turning it off purges the
  local queue, sends a single `opt_out` event, and stops all further sending.
- **Disclosure.** Next to the switch, the product shows its Install ID, the receiver's host name
  and a link to the privacy policy.
- **Erasure.** A user can quote their Install ID to the developer and have every event for that
  Install ID deleted. Receivers must support this deletion.
- **No audio-thread work.** The client does no network or file I/O on the audio thread and never
  blocks the interface. Events are queued on disk and sent in batches, so being offline loses
  nothing and does not affect playback.

## Repository contents

| File | Contents |
|---|---|
| [SPEC.md](SPEC.md) | The standard: promises, consent, wire format, and the rules for clients, receivers and hosts. |
| [schema/batch.schema.json](schema/batch.schema.json) | JSON Schema for the request a client sends. |
| [schema/remote.schema.json](schema/remote.schema.json) | JSON Schema for the description a remote publishes. |
| [schema/apa.schema.json](schema/apa.schema.json) | JSON Schema for `apa/apa.json`, the manifest that describes a product's events and props. |
| [schema/apa-part.schema.json](schema/apa-part.schema.json) | JSON Schema for the optional part files the manifest lists. |
| [examples/](examples/) | Requests, a remote description and an `apa` folder ([examples/apa](examples/apa/)) that validate against the schemas. |
| [kit/](kit/) | Reference clients: a JUCE module, a JavaScript file for add-ons that are web pages, and installer scripts. |

## Request format

A client sends one `POST` of JSON to its remote. Each request carries a `context` shared by its
events and an array of events:

```json
{
  "spec": "0.1",
  "context": {
    "product": "example-synth",
    "version": "1.4.0",
    "install_id": "3f2f5f3e-8d19-4d3e-9c1a-2f6a1b7c9d0e",
    "os": "macos",
    "host": "reaper",
    "format": "vst3"
  },
  "events": [
    { "event": "launched", "ts": 1764844800 },
    { "event": "preset_loaded", "ts": 1764844861, "props": { "preset": "Glass Pad", "source": "factory" } }
  ]
}
```

There is no other endpoint or format.

## Reserved events

| Area | Reserved events |
|---|---|
| Running and using | `launched`, `first_run`, `upgraded`, `opened`, `closed`, `panel_opened`, `panel_closed`, `control_changed`, `preset_loaded`, `config_snapshot`, `audio_context` |
| Stability | `crashed`, `hang_detected`, `error_shown`, `perf_sample` |
| Licences and trials | `trial_started`, `trial_ended`, `license_activated`, `license_deactivated`, `license_failed` |
| Installing and updating | `install_started`, `install_finished`, `install_failed`, `uninstalled`, `update_offered`, `update_accepted` |
| Consent | `opt_out`, `opt_in` |

Products may also send event names of their own.

## Describing your events

A dashboard can count `voice_added` but cannot say what it means. A developer may publish an
`apa` folder (spec section 6.3) at the root of any public repository, the product's own or one
that holds only the folder, with plain JSON that labels and explains each event, each prop and
each value, and says how a number should be summed up. It holds no code.

The same folder can say who the developer is (name, about, website, logo, accent colour and
links) and carry each product's icon and up to six screenshots, so a receiver can show them in
its dashboards and on public pages. A folder can hold only the developer, to describe a team.

```
apa/
  apa.json        the manifest: spec, products, developer, groups, events, props, channels, parts
  controls.json   optional parts the manifest lists, at most 20, each 256 KB at most
  icon.png        pictures the manifest names: PNG, JPEG or WebP, never SVG
  logo.png        (icon and logo square, 256 KB at most; screenshots 2 MB at most)
  images/main.png
```

- **Schemas.** [schema/apa.schema.json](schema/apa.schema.json) for the manifest and
  [schema/apa-part.schema.json](schema/apa-part.schema.json) for each part. The worked example is
  [examples/apa](examples/apa/).
- **Template.** [sournd/apa-template](https://github.com/sournd/apa-template) is a GitHub
  template repository with a minimal folder: press **Use this template** and keep the copy public.
- **Pointing a receiver at it.** How is up to the receiver. A receiver reads `apa/apa.json` and
  the parts it lists, checks every file against the schemas, keeps the last folder that passed,
  and uses the labels wherever the events appear. On the hosted receiver at
  [audiopluginanalytics.com](https://audiopluginanalytics.com), paste the repository address on
  the project's Settings page under **Event descriptions**, and on the team page for a folder
  that describes the developer.
- **It only describes.** Events it leaves out are still accepted and shown under their own names.
  It may label the values you chose for reserved events (control IDs, panels, link labels, error
  reasons, `config_snapshot` keys) but never change what a reserved event means.

The kit's notes on writing one for your own events are in
[kit/README.md](kit/README.md#describing-your-events-the-apa-folder).

## Working with existing tools

- **JUCE `juce_analytics`.** The wire format maps onto an `AnalyticsDestination`. A product that
  already logs through `juce::Analytics` can add a destination and keep its existing call sites.
- **PostHog, Mixpanel, Amplitude, GA4, Matomo or your own database.** A receiver may forward
  events to another analytics tool. Rule R5 applies to the forwarded copies: erasing an Install
  ID must erase them as well.
- **Sentry, BugSplat, Crashpad.** Crash dumps stay in the crash reporting tool, under that tool's
  own consent. The `crashed` event records the crash and can carry the tool's report ID so the
  two records can be matched.
- **iLok, Moonbase, Keygen, Gumroad.** Licence events record that an activation was attempted and
  its outcome. Licence keys, account details and order details are not sent.

## Intended users

- **Plugin developers** (VST3, AU, AAX, CLAP, LV2, standalone) who want usage data without
  running a third-party analytics SDK inside a DAW session.
- **Add-on developers** targeting hosts with an add-on system, where the product is a web page
  or a script.
- **Hosts** that want to offer users one consent switch across all products and one place to see
  what each product sends. Spec section 9 covers host behaviour.

## Implementing it

1. Read [SPEC.md](SPEC.md). Section 3 lists the obligations a conforming product takes on
   towards its users.
2. Run a receiver at a URL you control. It must accept the `POST`, validate it against the
   schema and follow section 8.
3. Add a client that follows section 7 and point it at your remote. The [kit](kit/) has clients
   for JUCE, for web pages and for installers.
4. In the product's settings, show the analytics switch, the Install ID, the remote's host name
   and your privacy policy link.

The reference clients in [kit/](kit/README.md) are at version 0.1.0: a JUCE module, one
JavaScript file and two installer scripts, plus a local catcher that validates every batch
against the schema. By default they send to the hosted receiver at
[audiopluginanalytics.com](https://audiopluginanalytics.com); pointing them at your own remote
is a one-line change. A reference receiver is planned. To give your own events labels and descriptions on a
dashboard, add an `apa` folder (see [Describing your events](#describing-your-events)).

## Maintainer

The standard is maintained by [sOURnd](https://sournd.com). It is based on the event format our
own plugins have used in production since August 2026.

## Licence

The standard's text is licensed under [CC BY 4.0](LICENSE-CC-BY-4.0). The schemas, the examples
and the kit are licensed under the [Apache License 2.0](LICENSE-APACHE-2.0), with a [NOTICE](NOTICE)
that must be distributed with them. See [LICENSE.md](LICENSE.md). Implementing the standard in
your own product requires no licence or permission.
