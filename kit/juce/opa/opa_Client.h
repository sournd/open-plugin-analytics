/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
*/

#pragma once

namespace opa
{

/**
    The client of SPEC.md section 7.

        opa::Options options;
        options.developer    = "example-audio";
        options.version      = JucePlugin_VersionString;
        options.consentModel = opa::ConsentModel::notice;

        opa::Client analytics { "example-synth", opa::hosted ("your-project-key"), options };

        analytics.presetLoadedFactory ("Glass Pad");
        analytics.controlChanged ("cutoff", 1200.0);

    Make one wherever it suits you: one in each plugin instance is fine. Every Client in a process that names
    the same product shares one queue and one sending thread, and `launched` is still sent once.

    Call it from the message thread or from a thread of your own. Never call it from the audio thread: it
    takes a lock and allocates (rule C1). Nothing here waits for the network or for the disk, except the two
    small files a constructor reads and the one `setConsent` writes.
*/
class Client
{
public:
    Client (const juce::String& product, const Remote& where, const Options& options = {})
        : core (detail::Core::acquire (product, where, options))
    {
    }

    Client (const Client& other)  : core (other.core) {}

    //==============================================================================
    /** False when the product, the developer folder or the remote was refused. `problem()` says why. A client
        that is not usable does nothing and sends nothing. */
    bool isUsable() const                          { return core->isUsable(); }
    juce::String problem() const                   { return core->getProblem(); }

    //==============================================================================
    // Consent (SPEC.md section 4).

    /** What the person chose, as it is stored on the device. */
    Consent consent() const                        { return core->getConsent(); }

    /** True until the person has chosen. Under `opt_in`, ask. Under `notice`, show the notice. */
    bool needsConsentPrompt() const                { return core->isUsable() && core->getConsent() == Consent::unset; }

    /** The switch of promise P4. `denied` stops everything at once, deletes what is queued and sends one last
        `opt_out`. `granted` after `denied` sends one `opt_in` and resumes. */
    void setConsent (Consent choice)               { core->setConsent (choice); }

    /** For a host that asks the person once for every product (SPEC.md 9, H1). `denied` from the host wins. */
    void setHostConsent (std::optional<Consent> fromHost)   { core->setHostConsent (fromHost); }

    /** True when events are being recorded right now: the choice, the model, DO_NOT_TRACK and a retired
        remote all taken into account. */
    bool isRecording() const                       { return core->isRecording(); }

    bool isDoNotTrack() const                      { return core->isDoNotTrack(); }

    /** True in dev mode: `Options::debug`, or OPA_DEBUG=1 in the environment. */
    bool isDebug() const                           { return core->isDebug(); }
    ConsentModel consentModel() const              { return core->getConsentModel(); }

    //==============================================================================
    // What promise P5 asks the product to show beside the switch.

    juce::String installId() const                 { return core->getInstallId(); }
    juce::String remoteHost() const                { return core->getRemoteHost(); }

    /** How many events are waiting to be sent. For a debug readout. */
    int queued() const                             { return core->getQueued(); }

    //==============================================================================
    // Context that is only known after the constructor.

    /** The host application's own name, or "standalone". */
    void setHost (const juce::String& hostName, const juce::String& hostVersion = {})   { core->setHost (hostName, hostVersion); }
    void setFormat (Format format)                 { core->setFormat (format); }

    /** A label for what the product is doing, reported as `stage` if this run dies. */
    void setStage (const Label& stage)             { core->setStage (stage.toString()); }

    /** Asks the client's thread to send now instead of at the next scheduled time. Returns at once. */
    void sendNow()                                 { core->sendNow(); }

    //==============================================================================
    /** Any event of your own. The name and every text value are Labels: text you wrote. */
    void track (const Label& event, const Props& props = {}, const Throttle& throttle = {})
    {
        core->record (event.toString(), props, throttle);
    }

    //==============================================================================
    // The reserved events of SPEC.md 5.5. `launched`, `first_run`, `upgraded` and `crashed` send themselves.

    void opened()
    {
        openedAt = juce::Time::getMillisecondCounterHiRes();
        core->record ("opened", {});
    }

    /** Sends `closed` with the seconds since `opened`. Does nothing when `opened` was not called first. */
    void closed()
    {
        if (openedAt <= 0)
            return;

        core->record ("closed", Props().number ("seconds", secondsSince (openedAt)));
        openedAt = 0;
    }

    void panelOpened (const Label& panel)
    {
        panels[panel.toString()] = juce::Time::getMillisecondCounterHiRes();
        core->record ("panel_opened", Props().text ("panel", panel));
    }

    /** Sends `panel_closed` with the dwell time. Does nothing when that panel was not opened first. */
    void panelClosed (const Label& panel)
    {
        const auto found = panels.find (panel.toString());

        if (found == panels.end())
            return;

        core->record ("panel_closed", Props().text ("panel", panel).number ("seconds", secondsSince (found->second)));
        panels.erase (found);
    }

    /** The person moved a control by hand. Not automation, not a preset recall. One for each control a minute. */
    void controlChanged (const Label& control)
    {
        core->record ("control_changed", Props().text ("control", control), Throttle::perMinute (control));
    }

    /** The same, with where the person left the control, in its own units: a switch as 0 or 1, a choice as its
        position. Within the minute the first move travels, with its value. */
    void controlChanged (const Label& control, double value)
    {
        core->record ("control_changed", Props().text ("control", control).number ("value", value), Throttle::perMinute (control));
    }

    /** A factory preset loaded, and the load succeeded (rule C6). */
    void presetLoadedFactory (const Label& preset)
    {
        core->record ("preset_loaded", Props().text ("source", "factory").text ("preset", preset));
    }

    /** One of the person's own presets loaded. Its name never travels. */
    void presetLoadedUser()
    {
        core->record ("preset_loaded", Props().text ("source", "user"));
    }

    /** When you only hold a name: it is sent when it is on your factory list, and left out when it is not. */
    void presetLoaded (const juce::String& name, const Allowed& factoryPresets)
    {
        if (factoryPresets.contains (name))
            presetLoadedFactory (Label::own (name));
        else
            presetLoadedUser();
    }

    void errorShown (const Label& reason)
    {
        core->record ("error_shown", Props().text ("reason", reason));
    }

    /** Sends the reason when it is one of your fixed strings, and `other` when it is not. */
    void errorShown (const juce::String& reason, const Allowed& reasons)
    {
        errorShown (reasons.pick (reason, Label::other()));
    }

    /** The person opened a link the product shows. Name it by your own label, such as `manual` or `store`,
        never by its address (SPEC.md 5.8). */
    void linkOpened (const Label& link)
    {
        core->record ("link_opened", Props().text ("link", link));
    }

    /** How the product is set right now, in your own keys. At most one an hour, up to 120 keys. */
    void configSnapshot (const Props& settings)
    {
        core->record ("config_snapshot", settings, Throttle::perHour ("all"));
    }

    void audioContext (double sampleRate, int blockSize, int channels)
    {
        core->record ("audio_context", Props().number ("sample_rate", sampleRate).number ("block_size", blockSize).number ("channels", channels));
    }

    void hangDetected (int seconds)
    {
        core->record ("hang_detected", Props().number ("seconds", seconds));
    }

    /** A reading of the product's own load. At most one an hour. */
    void perfSample (double cpuPercent, std::optional<int> xruns = {})
    {
        Props props;
        props.number ("cpu_pct", cpuPercent);

        if (xruns.has_value())
            props.number ("xruns", *xruns);

        core->record ("perf_sample", props, Throttle::perHour ("all"));
    }

    //==============================================================================
    // Licences and trials. No key, account, order, email or machine identifier goes in any of these, and none
    // of them takes one.

    void trialStarted (std::optional<int> days = {})
    {
        Props props;

        if (days.has_value())
            props.number ("days", *days);

        core->record ("trial_started", props);
    }

    void trialEnded (TrialEnd reason)
    {
        core->record ("trial_ended", Props().text ("reason", reason == TrialEnd::expired ? Label ("expired")
                                                             : reason == TrialEnd::activated ? Label ("activated")
                                                                                             : Label::other()));
    }

    /** `provider` is your slug for the licensing system: "ilok", "moonbase", "keygen", "own". */
    void licenseActivated (const Label& provider, std::optional<Label> edition = {})
    {
        Props props;
        props.text ("provider", provider);

        if (edition.has_value())
            props.text ("edition", *edition);

        core->record ("license_activated", props);
    }

    void licenseDeactivated()
    {
        core->record ("license_deactivated", {});
    }

    void licenseFailed (const Label& reason)
    {
        core->record ("license_failed", Props().text ("reason", reason));
    }

    void licenseFailed (const juce::String& reason, const Allowed& reasons)
    {
        licenseFailed (reasons.pick (reason, Label::other()));
    }

    //==============================================================================
    // Updates. The version is yours, from your own update feed. Anything that does not look like a version
    // (letters, digits, dots, plus, minus, underscore, up to 32) is not sent.

    void updateOffered (const juce::String& toVersion)
    {
        if (detail::isVersion (toVersion))
            core->record ("update_offered", Props().text ("to", Label::own (toVersion)));
    }

    void updateAccepted (const juce::String& toVersion)
    {
        if (detail::isVersion (toVersion))
            core->record ("update_accepted", Props().text ("to", Label::own (toVersion)));
    }

private:
    static juce::int64 secondsSince (double startMs)
    {
        return (juce::int64) juce::jmax (0.0, (juce::Time::getMillisecondCounterHiRes() - startMs) / 1000.0);
    }

    std::shared_ptr<detail::Core> core;

    // Dwell times belong to this Client, which is one window. Use them from the message thread.
    double openedAt = 0;
    std::map<juce::String, double> panels;

    Client& operator= (const Client&) = delete;
    JUCE_LEAK_DETECTOR (Client)
};

} // namespace opa
