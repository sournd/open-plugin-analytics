/*
    Open Plugin Analytics: the console test for the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    Usage: opa-juce-test <scenario> <data-root> [remote]

    Each scenario plays a product through one run. The remote comes from the third argument, or from the
    environment variable OPA_REMOTE when the driver sets it. The driver (../juce.test.mjs) runs a local catcher
    and checks what arrived. This program prints one `key=value` line for each thing the driver needs to know.
*/

#include <JuceHeader.h>

#include <cstdlib>
#include <iostream>
#include <mutex>

namespace
{

std::atomic<int> sends { 0 }, lastStatus { -1 }, sendsOffOwnThread { 0 };
juce::Thread::ThreadID mainThread;

std::mutex outputMutex;

void say (const juce::String& key, const juce::String& value)
{
    const std::lock_guard<std::mutex> guard (outputMutex);
    std::cout << key << "=" << value << std::endl;
}

void say (const juce::String& key, int value)      { say (key, juce::String (value)); }
void say (const juce::String& key, bool value)     { say (key, juce::String (value ? "true" : "false")); }

bool waitUntil (const std::function<bool()>& done, int timeoutMs)
{
    const auto end = juce::Time::getMillisecondCounterHiRes() + timeoutMs;

    while (juce::Time::getMillisecondCounterHiRes() < end)
    {
        if (done())
            return true;

        juce::Thread::sleep (20);
    }

    return done();
}

/** Short timings, so a run takes seconds. The behaviour is the same as with the defaults. */
opa::Options testOptions (const juce::File& root)
{
    opa::Options o;
    o.developer = "example-audio";
    o.version = "1.4.0";
    o.consentModel = opa::ConsentModel::notice;
    o.dataRoot = root;
    o.timing.firstSendSeconds = 1;
    o.timing.intervalSeconds = 2;
    o.timing.writeDelayMs = 100;
    o.timing.heartbeatSeconds = 1;
    o.timing.connectTimeoutMs = 3000;

    o.onSend = [] (const opa::SendResult& r)
    {
        // Rule C1: a send happens on the client's own thread, never on the thread that made the client.
        auto* current = juce::Thread::getCurrentThread();

        if (current == nullptr || current->getThreadName() != "opa" || juce::Thread::getCurrentThreadId() == mainThread)
            ++sendsOffOwnThread;

        lastStatus = r.status;
        ++sends;
    };

    return o;
}

const char* product = "example-synth";

//==============================================================================
int basic (const juce::File& root, const opa::Remote& where)
{
    auto options = testOptions (root);
    options.host = "REAPER";
    options.hostVersion = "7.30";
    options.format = opa::Format::vst3;
    options.channel = "direct";

    opa::Client client { product, where, options };
    opa::Client second { product, where, options };   // a second plugin instance in the same process

    say ("usable", client.isUsable());
    say ("install_id", client.installId());
    say ("same_install_id", client.installId() == second.installId());
    say ("remote_host", client.remoteHost());
    say ("needs_prompt", client.needsConsentPrompt());
    say ("recording", client.isRecording());

    const opa::Allowed factoryPresets { "Glass Pad", "Warm Keys" };
    const opa::Allowed errorReasons { "sample_rate_unsupported", "preset_file_damaged" };

    client.opened();
    client.panelOpened ("sounds");

    for (int i = 0; i < 50; ++i)
        client.controlChanged ("cutoff");            // a burst: one travels

    second.controlChanged ("cutoff");                // the same key from the other instance: still one
    client.controlChanged ("resonance", 0.5);         // with where it was left

    client.presetLoadedFactory ("Glass Pad");
    client.presetLoaded ("Warm Keys", factoryPresets);
    client.presetLoaded ("My Song 7 final FINAL", factoryPresets);                     // theirs: no name travels
    client.errorShown ("sample_rate_unsupported", errorReasons);
    client.errorShown ("Could not open /Users/bob/Music/take3.wav", errorReasons);     // theirs: becomes `other`
    client.linkOpened ("manual");

    client.perfSample (12.5, 2);
    client.perfSample (99.0);                        // inside the hour: held
    client.audioContext (48000.0, 512, 2);
    client.hangDetected (4);

    client.trialStarted (14);
    client.trialEnded (opa::TrialEnd::activated);
    client.licenseActivated ("ilok", opa::Label ("pro"));
    client.licenseDeactivated();
    client.licenseFailed ("network");

    client.updateOffered ("1.5.0");
    client.updateOffered ("../../etc/passwd");       // not a version: not sent
    client.updateAccepted ("1.5.0");

    opa::Props snapshot;

    for (int i = 0; i < 30; ++i)
        snapshot.number (opa::Label::own ("knob_" + juce::String (i)), i * 0.5);

    snapshot.flag ("oversampling", true).text ("mode", "poly");
    client.configSnapshot (snapshot);

    client.track ("sequence_exported", opa::Props().number ("steps", 16).flag ("swing", false));
    client.track ("Not A Valid Name");               // refused, with an assertion in a debug build

    // Through juce::Analytics, for a product that already logs that way.
    opa::AnalyticsRules rules;
    rules.allow ("theme", { "dark", "light" }).allowAnyValueFor ("page");

    auto* destination = new opa::JuceAnalyticsDestination (client, rules);
    juce::Analytics::getInstance()->setUserId ("bob@example.com");                       // must never travel

    juce::StringPairArray userProperties, parameters;
    userProperties.set ("plan", "pro");
    parameters.set ("theme", "dark");
    parameters.set ("Font Size", "14");
    parameters.set ("typed", "Bob's secret project");                                    // not listed: becomes `other`
    parameters.set ("page", "settings");
    parameters.set ("enabled", "true");

    juce::Analytics::getInstance()->setUserProperties (userProperties);                  // must never travel
    juce::Analytics::getInstance()->addDestination (destination);
    juce::Analytics::getInstance()->logEvent ("Theme Changed", parameters);

    for (int i = 0; i < 10; ++i)
        second.track ("step_done", opa::Props().number ("n", i));                        // enough for a second request

    juce::Thread::sleep (1100);
    client.panelClosed ("sounds");
    client.panelClosed ("never_opened");             // no matching open: nothing is sent
    client.closed();

    const auto drained = waitUntil ([&] { return sends > 0 && client.queued() == 0; }, 8000)
                          && waitUntil ([&] { juce::Thread::sleep (400); return client.queued() == 0; }, 4000);

    say ("drained", drained);
    say ("sends", sends.load());
    say ("sends_off_own_thread", sendsOffOwnThread.load());

    opa::Options described;
    opa::describeHost (described);
    say ("described_format", juce::String (opa::detail::toString (described.format)));
    say ("described_host", described.host);

    return drained ? 0 : 1;
}

//==============================================================================
/** Records a few events and leaves. With a dead remote they stay queued. With a live one they go. */
int session (const juce::File& root, const opa::Remote& where, const juce::String& version, int events, int waitMs)
{
    auto options = testOptions (root);
    options.version = version;

    opa::Client client { product, where, options };

    for (int i = 0; i < events; ++i)
        client.track ("step_done", opa::Props().number ("n", i));

    client.sendNow();
    waitUntil ([] { return sends > 0; }, 6000);
    juce::Thread::sleep (waitMs);

    say ("install_id", client.installId());
    say ("sends", sends.load());
    say ("last_status", lastStatus.load());
    say ("queued", client.queued());
    say ("sends_off_own_thread", sendsOffOwnThread.load());
    return 0;
}

int cap (const juce::File& root, const opa::Remote& where)
{
    auto options = testOptions (root);
    options.queueCap = 30;
    options.timing.firstSendSeconds = 3600;
    options.timing.sendWhenQueued = 100000;

    opa::Client client { product, where, options };

    for (int i = 0; i < 100; ++i)
    {
        client.track ("step_done", opa::Props().number ("n", i));

        if (i % 10 == 9)
            juce::Thread::sleep (150);   // several writes, so the cap is applied to the file more than once
    }

    waitUntil ([&] { juce::Thread::sleep (300); return client.queued() == 30; }, 4000);
    say ("queued", client.queued());
    return 0;
}

int optIn (const juce::File& root, const opa::Remote& where)
{
    auto options = testOptions (root);
    options.consentModel = opa::ConsentModel::optIn;

    opa::Client client { product, where, options };
    say ("needs_prompt", client.needsConsentPrompt());
    say ("recording_before", client.isRecording());

    client.track ("before_consent");
    client.sendNow();
    juce::Thread::sleep (1500);

    say ("sends_before", sends.load());
    say ("queued_before", client.queued());

    client.setConsent (opa::Consent::granted);
    say ("recording_after", client.isRecording());
    client.track ("after_consent");
    client.sendNow();

    waitUntil ([&] { return sends > 0 && client.queued() == 0; }, 6000);
    say ("sends_after", sends.load());
    return 0;
}

int switchOff (const juce::File& root, const opa::Remote& where)
{
    opa::Client client { product, where, testOptions (root) };

    for (int i = 0; i < 10; ++i)
        client.track ("step_done", opa::Props().number ("n", i));

    juce::Thread::sleep (300);                       // long enough for them to reach the queue file
    say ("queued_before", client.queued());

    client.setConsent (opa::Consent::denied);        // promise P4
    client.track ("after_off");

    waitUntil ([] { return sends > 0; }, 6000);
    juce::Thread::sleep (300);
    say ("sends_after_off", sends.load());
    say ("queued_after_off", client.queued());
    say ("recording_after_off", client.isRecording());

    client.track ("still_off");
    client.sendNow();
    juce::Thread::sleep (2600);                      // past a scheduled send: still nothing
    say ("sends_while_off", sends.load());

    client.setConsent (opa::Consent::granted);
    client.track ("back_on");
    client.sendNow();
    waitUntil ([&] { return sends > 1 && client.queued() == 0; }, 6000);
    say ("sends_after_on", sends.load());
    return 0;
}

/** A run that starts with whatever choice is already on disk, records one event and leaves. */
int quiet (const juce::File& root, const opa::Remote& where)
{
    opa::Client client { product, where, testOptions (root) };
    say ("consent", juce::String (opa::detail::consentToString (client.consent())));
    say ("recording", client.isRecording());
    say ("do_not_track", client.isDoNotTrack());
    say ("usable", client.isUsable());
    say ("problem", client.problem());
    say ("install_id", client.installId());

    client.track ("quiet_event");
    client.sendNow();
    juce::Thread::sleep (2600);

    say ("sends", sends.load());
    say ("queued", client.queued());
    return 0;
}

/** Holds a full queue against a remote that keeps refusing, to show the client does not hammer it. */
int refused (const juce::File& root, const opa::Remote& where)
{
    opa::Client client { product, where, testOptions (root) };

    for (int i = 0; i < 24; ++i)
        client.track ("step_done", opa::Props().number ("n", i));

    juce::Thread::sleep (3700);
    say ("sends", sends.load());
    say ("last_status", lastStatus.load());
    say ("queued", client.queued());
    return 0;
}

/** Dies without a clean exit. No destructor runs, so the marker of rule C9 stays behind. */
int crashVictim (const juce::File& root, const opa::Remote& where)
{
    auto options = testOptions (root);
    options.version = "1.3.9";

    auto* client = new opa::Client { product, where, options };
    client->setStage ("exporting");
    client->track ("step_done");
    juce::Thread::sleep (2300);
    std::cout << "dying=true" << std::endl;
    std::_Exit (3);
}

/** Stays alive for a while, so another process can start beside it. */
int longRun (const juce::File& root, const opa::Remote& where)
{
    opa::Client client { product, where, testOptions (root) };
    std::cout << "running=true" << std::endl;
    juce::Thread::sleep (4000);
    return 0;
}

/** Dev mode switched on in code, with the lines handed to a sink of our own. */
int debugRun (const juce::File& root, const opa::Remote& where)
{
    auto options = testOptions (root);
    options.debug = true;
    options.channel = "direct";      // dev mode sends `dev` whatever this says
    options.queueCap = 25;

    options.onLog = [] (const juce::String& line)
    {
        const std::lock_guard<std::mutex> guard (outputMutex);
        std::cout << "log=" << line << std::endl;
    };

    opa::Client client { product, where, options };
    say ("debug", client.isDebug());
    say ("install_id", client.installId());

    client.presetLoadedFactory ("Glass Pad");
    client.controlChanged ("cutoff");
    client.controlChanged ("cutoff");                // throttled: a line says so
    client.track ("Not A Valid Name");               // refused: a line says so

    client.sendNow();
    waitUntil ([&] { return sends > 0 && client.queued() == 0; }, 6000);

    client.setConsent (opa::Consent::denied);
    client.track ("after_off");                      // refused: a line says why
    waitUntil ([] { return sends > 1; }, 6000);
    juce::Thread::sleep (300);

    say ("sends", sends.load());
    return 0;
}

int remoteCheck()
{
    const char* const candidates[] = {
        "https://stats.example.com/in/abc", "https://stats.example.com:8443/collect?k=1",
        "http://localhost:8131/in/abc", "http://127.0.0.1:8131/in/abc", "http://[::1]:8131/in/abc",
        "http://example.com/in/abc", "http://localhost.example.com/in/abc", "http://127.0.0.1.example.com/in/abc",
        "http://user@localhost/in/abc", "https://user:pass@example.com/in", "ftp://example.com/in", "example.com/in",
        "https://", "http://192.168.1.10/in/abc", "https://exa mple.com/in"
    };

    for (auto* c : candidates)
    {
        const auto checked = opa::detail::checkRemote (c);
        std::cout << "remote " << (checked.url.isNotEmpty() ? "ok " : "no ") << c << " host=" << checked.host << std::endl;
    }

    say ("hosted", opa::hosted ("abc123").url);
    say ("hosted_bad", opa::hosted ("abc/../123").url);

    for (int i = 0; i < 200; ++i)
        if (! opa::detail::isInstallId (opa::detail::makeInstallId()))
            return 1;

    say ("install_ids_valid", true);
    say ("slug", opa::detail::slugify ("Ableton Live 12 Suite"));
    say ("name", opa::detail::nameify ("Preset Loaded!"));
    return 0;
}

} // namespace

//==============================================================================
int main (int argc, char* argv[])
{
    const juce::ScopedJuceInitialiser_GUI initialiser;
    mainThread = juce::Thread::getCurrentThreadId();

    const juce::StringArray args (argv + 1, argc - 1);
    const auto scenario = args[0];

    if (scenario == "remote-check")
        return remoteCheck();

    if (args.size() < 2)
    {
        std::cerr << "usage: opa-juce-test <scenario> <data-root> [remote]" << std::endl;
        return 2;
    }

    const juce::File root (args[1]);
    const auto where = opa::remote (args.size() > 2 ? args[2] : juce::String ("https://remote.invalid/in/unset"));

    if (scenario == "basic")          return basic (root, where);
    if (scenario == "session")        return session (root, where, args.size() > 3 ? args[3] : juce::String ("1.4.0"), 5, 300);
    if (scenario == "cap")            return cap (root, where);
    if (scenario == "opt-in")         return optIn (root, where);
    if (scenario == "switch-off")     return switchOff (root, where);
    if (scenario == "quiet")          return quiet (root, where);
    if (scenario == "refused")        return refused (root, where);
    if (scenario == "crash-victim")   return crashVictim (root, where);
    if (scenario == "long-run")       return longRun (root, where);
    if (scenario == "debug")          return debugRun (root, where);

    std::cerr << "unknown scenario " << scenario << std::endl;
    return 2;
}
