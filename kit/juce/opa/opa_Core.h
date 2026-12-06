/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    The part every `opa::Client` in one process shares for one product: the consent state, the queue on disk,
    the crash marker and the one thread that does all file and network work.

    Threads. The thread is owned and joined: it is a member, it starts in the constructor and the destructor
    stops it and waits for it, so it can never outlive the module that holds its code. Nothing here uses a
    timer, the message thread or a detached thread. Callers hand events over under a short lock and return.
*/

#pragma once

namespace opa::detail
{

class Core final : private juce::Thread
{
public:
    //==============================================================================
    /** One Core for each product folder in the process, shared by every Client that names it. */
    static std::shared_ptr<Core> acquire (const juce::String& product, const Remote& remote, const Options& options)
    {
        static std::mutex mutex;
        static std::map<juce::String, std::weak_ptr<Core>> cores;
        static std::set<juce::String> launched;

        const auto root = options.dataRoot == juce::File() ? defaultDataRoot() : options.dataRoot;
        const auto key = root.getFullPathName() + "|" + options.developer + "|" + product
                           + (debugAskedFor (options) ? "|dev" : "");

        const std::lock_guard<std::mutex> guard (mutex);

        if (auto existing = cores[key].lock())
            return existing;

        // `launched` means once for each process, so only the first Core for a product says it.
        const auto firstInProcess = launched.insert (key).second;

        auto made = std::shared_ptr<Core> (new Core (product, remote, options, root, firstInProcess));

        if (made->isUsable())
            cores[key] = made;

        return made;
    }

    ~Core() override
    {
        if (isThreadRunning())
        {
            signalThreadShouldExit();

            {
                const juce::ScopedLock sl (lock);

                if (inFlight != nullptr)
                    inFlight->cancel();
            }

            notify();
            stopThread (options.timing.connectTimeoutMs + 4000);
        }

        // A clean exit: the marker of rule C9 goes.
        if (markerFile != juce::File())
            markerFile.deleteFile();
    }

    //==============================================================================
    bool isUsable() const noexcept                { return usable; }
    const juce::String& getProblem() const        { return problem; }
    const juce::String& getInstallId() const      { return installId; }
    const juce::String& getRemoteHost() const     { return remote.host; }
    const juce::String& getRemoteUrl() const      { return remote.url; }
    const juce::String& getProduct() const        { return product; }
    ConsentModel getConsentModel() const          { return options.consentModel; }
    bool isDoNotTrack() const noexcept            { return doNotTrack; }
    bool isDebug() const noexcept                 { return debug; }
    juce::File getFolder() const                  { return productDir; }

    /** Events waiting: those in the queue file and those not yet written to it. */
    int getQueued() const
    {
        const juce::ScopedLock sl (lock);
        return queued.load() + pending.size();
    }

    Consent getConsent() const
    {
        const juce::ScopedLock sl (lock);
        return stored;
    }

    Consent getEffectiveConsent() const
    {
        const juce::ScopedLock sl (lock);
        return doNotTrack ? Consent::denied : effectiveLocked();
    }

    bool isRecording() const
    {
        const juce::ScopedLock sl (lock);
        return recordingAllowedLocked();
    }

    //==============================================================================
    /** The switch of promise P4. Returns at once: the purge and the `opt_out` happen on the client's thread. */
    void setConsent (Consent choice)
    {
        if (! usable || choice == Consent::unset)
            return;

        const NotesOnExit notesOnExit { *this };

        {
            // Held across the change and the write, so the client's thread never reads a half-made choice.
            const juce::ScopedLock il (installLock);

            {
                const juce::ScopedLock sl (lock);

                if (stored == choice)
                    return;

                const auto before = effectiveLocked();
                stored = choice;
                consentChangedLocked (before, effectiveLocked());
            }

            saveInstall();
        }

        saveState();
        notify();
    }

    /** SPEC.md 9, H1. `denied` from the host wins over the product's own choice. */
    void setHostConsent (std::optional<Consent> fromHost)
    {
        if (! usable)
            return;

        const NotesOnExit notesOnExit { *this };

        {
            const juce::ScopedLock sl (lock);
            const auto before = effectiveLocked();
            hostConsent = fromHost;
            consentChangedLocked (before, effectiveLocked());
        }

        saveState();
        notify();
    }

    void setHost (const juce::String& hostName, const juce::String& itsVersion)
    {
        const juce::ScopedLock sl (lock);
        host = slugify (hostName);
        hostVersion = itsVersion.trim().substring (0, 64);
    }

    void setFormat (Format f)
    {
        const juce::ScopedLock sl (lock);
        format = f;
    }

    void setStage (const juce::String& label)
    {
        {
            const juce::ScopedLock sl (lock);
            stage = label.substring (0, 256).removeCharacters ("\r\n");
        }

        markerDirty = true;
        notify();
    }

    void sendNow()
    {
        sendRequested = true;
        notify();
    }

    //==============================================================================
    /** Hands one event to the queue. Cheap, and safe from any thread except the audio thread. */
    void record (const juce::String& name, const Props& props, const Throttle& throttle = {})
    {
        if (! usable)
            return;

        if (! isName (name))
        {
            if (debug)
                say ("not recorded: \"" + name.substring (0, 80) + "\" is not a valid event name");

            jassertfalse;   // event names match ^[a-z][a-z0-9_]{0,63}$
            return;
        }

        const auto now = nowSeconds();
        const NotesOnExit notesOnExit { *this };

        {
            const juce::ScopedLock sl (lock);

            if (! recordingAllowedLocked())
            {
                if (debug)
                    notes.add ("not recorded " + name + ": " + whyNotLocked());

                return;
            }

            if (throttle.seconds > 0)
            {
                const auto key = name + ":" + throttle.key;
                const auto found = lastSeen.find (key);

                if (found != lastSeen.end() && now - found->second < throttle.seconds)
                {
                    if (debug)
                        notes.add ("not recorded " + name + ": at most one every " + juce::String (throttle.seconds)
                                   + " seconds" + (throttle.key.isNotEmpty() ? " for " + throttle.key : juce::String()));

                    return;
                }

                if (lastSeen.size() > 4096)
                    lastSeen.clear();

                lastSeen[key] = now;
            }

            pushLocked (makeEventLocked (name, now, props));
        }

        notify();
    }

private:
    //==============================================================================
    Core (const juce::String& productSlug, const Remote& chosenRemote, const Options& chosenOptions,
          const juce::File& root, bool firstInProcess)
        : juce::Thread ("opa"),
          product (productSlug),
          options (chosenOptions),
          debug (debugAskedFor (chosenOptions))
    {
        options.queueCap = juce::jmax (25, options.queueCap);

        auto candidate = chosenRemote.url;

        if (options.allowEnvironmentOverride)
        {
            const auto fromEnvironment = juce::SystemStats::getEnvironmentVariable ("OPA_REMOTE", {}).trim();

            if (fromEnvironment.isNotEmpty())
                candidate = fromEnvironment;
        }

        remote = checkRemote (candidate);

        if (! isSlug (product))                     problem = "The product must be a slug: lowercase letters, digits and dashes.";
        else if (! isSlug (options.developer))      problem = "Options::developer must be a slug: lowercase letters, digits and dashes.";
        else if (remote.url.isEmpty())              problem = remote.problem;

        if (problem.isNotEmpty())
        {
            if (debug)
                say ("not usable. " + problem);

            jassertfalse;   // read getProblem(): the client stays silent until this is fixed
            return;
        }

        // Dev mode keeps to a folder of its own, so it never shares an Install ID, a choice or a queue with
        // the released product on the same machine.
        const auto developerDir = root.getChildFile (options.developer).getChildFile (debug ? "opa-dev" : "opa");

        productDir  = developerDir.getChildFile (product);
        installFile = (options.sharing == Sharing::acrossDeveloperProducts ? developerDir : productDir).getChildFile ("install.txt");
        stateFile   = productDir.getChildFile ("state.txt");
        queueFile   = productDir.getChildFile ("queue.jsonl");

        if (! productDir.createDirectory())
        {
            problem = "The data folder could not be created.";

            if (debug)
                say ("not usable. " + problem);

            return;
        }

        fileLock = std::make_unique<juce::InterProcessLock> ("opa-" + juce::String::toHexString (productDir.getFullPathName().hashCode64()));

        version     = isVersion (options.version) ? options.version : juce::String();
        host        = slugify (options.host);
        hostVersion = options.hostVersion.trim().substring (0, 64);
        format      = options.format;
        channel     = debug ? juce::String ("dev") : isSlug (options.channel) ? options.channel : juce::String();
        doNotTrack  = juce::SystemStats::getEnvironmentVariable ("DO_NOT_TRACK", {}).trim() == "1";

        loadInstall();

        state = readKeyValues (stateFile);
        retired = state["retired_remote"] == remote.url;

        const auto lastVersion = state["last_version"];
        const auto firstRun = ! state.containsKey ("last_version");
        const auto upgradedFrom = (! firstRun && lastVersion != version && isVersion (lastVersion)) ? lastVersion : juce::String();

        state.set ("last_version", version);
        saveState();

        usable = true;

        if (debug)
            say ("dev mode. Product " + product + ", install " + installId + ", consent " + consentToString (stored)
                 + " under " + (options.consentModel == ConsentModel::notice ? "notice" : "opt_in")
                 + ", remote " + remote.host + ", channel dev, files in " + productDir.getFullPathName()
                 + (doNotTrack ? ". DO_NOT_TRACK is set, so nothing is recorded" : "")
                 + (retired ? ". This remote is retired, so nothing is recorded" : ""));

        if (options.lifecycleEvents && firstInProcess)
        {
            std::vector<Held> events;

            if (firstRun)
                events.push_back ({ "first_run", {} });
            else if (upgradedFrom.isNotEmpty())
                events.push_back ({ "upgraded", Props().text ("from", Label::own (upgradedFrom)) });

            events.push_back ({ "launched", {} });

            const juce::ScopedLock sl (lock);

            if (recordingAllowedLocked())
            {
                for (auto& e : events)
                    pushLocked (makeEventLocked (e.name, nowSeconds(), e.props));
            }
            else if (! retired && ! doNotTrack && effectiveLocked() == Consent::unset)
            {
                // Under opt_in nothing is recorded before the person agrees. If they agree during this run,
                // these are recorded then, stamped with that moment.
                if (debug)
                {
                    juce::StringArray heldNames;

                    for (auto& e : events)
                        heldNames.add (e.name);

                    notes.add ("held until consent is given: " + heldNames.joinIntoString (", "));
                }

                held = std::move (events);
            }
        }

        flushNotes();
        startThread (juce::Thread::Priority::low);
    }

    //==============================================================================
    struct Held
    {
        juce::String name;
        Props props;
    };

    struct ScopedFileLock
    {
        ScopedFileLock (juce::InterProcessLock& l, int timeoutMs)  : ipl (l), held (l.enter (timeoutMs)) {}
        ~ScopedFileLock()                                          { if (held) ipl.exit(); }

        juce::InterProcessLock& ipl;
        const bool held;
    };

    static double ms() noexcept     { return juce::Time::getMillisecondCounterHiRes(); }

    //==============================================================================
    // Dev mode (Options::debug). A line made while `lock` is held waits in `notes` and is written once the
    // lock is free, so whatever receives the lines can never be called with one of this class's locks held.

    static bool debugAskedFor (const Options& o)
    {
        return o.debug || (o.allowEnvironmentOverride
                           && juce::SystemStats::getEnvironmentVariable ("OPA_DEBUG", {}).trim() == "1");
    }

    void say (const juce::String& line) const
    {
        const auto text = "opa: " + line;

        if (options.onLog != nullptr)
            options.onLog (text);
        else
            juce::Logger::writeToLog (text);
    }

    void flushNotes()
    {
        if (! debug)
            return;

        juce::StringArray lines;

        {
            const juce::ScopedLock sl (lock);
            lines.swapWith (notes);
        }

        for (auto& line : lines)
            say (line);
    }

    struct NotesOnExit
    {
        Core& core;
        ~NotesOnExit()      { core.flushNotes(); }
    };

    juce::String whyNotLocked() const
    {
        if (retired)       return "the remote is retired";
        if (doNotTrack)    return "DO_NOT_TRACK is set";

        return effectiveLocked() == Consent::denied ? "consent is denied" : "consent is not given yet";
    }

    static juce::String describe (const juce::var& event)
    {
        return event["event"].toString()
             + (event.hasProperty ("props") ? " " + juce::JSON::toString (event["props"], true) : juce::String());
    }

    //==============================================================================
    Consent effectiveLocked() const
    {
        if (hostConsent.has_value() && *hostConsent == Consent::denied)
            return Consent::denied;

        if (stored == Consent::unset && hostConsent.has_value() && *hostConsent == Consent::granted)
            return Consent::granted;

        return stored;
    }

    bool recordingAllowedLocked() const
    {
        if (! usable || retired || doNotTrack)
            return false;

        const auto effective = effectiveLocked();

        return effective == Consent::granted
            || (effective == Consent::unset && options.consentModel == ConsentModel::notice);
    }

    void consentChangedLocked (Consent before, Consent after)
    {
        if (before == after)
            return;

        setState ("last_consent", consentToString (after));

        if (debug)
            notes.add ("consent is now " + consentToString (after));

        if (after == Consent::denied)
        {
            // Promise P4: everything unsent goes, here and (on the client's thread) on disk.
            pending.clear();
            held.clear();
            lastSeen.clear();
            setState ("purge_pending", "1");
            purgeRequested = true;
        }
        else if (after == Consent::granted)
        {
            if (before == Consent::denied && recordingAllowedLocked())
                pushLocked (makeEventLocked ("opt_in", nowSeconds(), {}));

            if (recordingAllowedLocked())
                for (auto& e : held)
                    pushLocked (makeEventLocked (e.name, nowSeconds(), e.props));

            held.clear();
        }
    }

    void pushLocked (juce::var event)
    {
        if (pending.isEmpty())
            pendingSince = ms();

        if (debug)
            notes.add ("recorded " + describe (event));

        pending.add (std::move (event));

        if (pending.size() > options.queueCap)
        {
            if (debug)
                notes.add ("dropped the oldest " + juce::String (pending.size() - options.queueCap)
                           + ": the queue holds at most " + juce::String (options.queueCap));

            pending.removeRange (0, pending.size() - options.queueCap);
        }
    }

    static void setIfNotEmpty (juce::DynamicObject& o, const char* key, const juce::String& value)
    {
        if (value.isNotEmpty())
            o.setProperty (key, value);
    }

    /** One event as it is queued. It carries the context it happened under, so an event queued before an
        update is still reported with the version it belongs to (SPEC.md 5.1). */
    juce::var makeEventLocked (const juce::String& name, juce::int64 ts, const Props& props) const
    {
        auto* o = new juce::DynamicObject();
        juce::var event (o);

        o->setProperty ("event", name);
        o->setProperty ("ts", ts);

        if (props.size() > 0)
        {
            auto* p = new juce::DynamicObject();
            const auto limit = name == "config_snapshot" ? 120 : 20;
            auto count = 0;

            for (auto& item : props.getItems())
            {
                if (++count > limit)
                {
                    jassertfalse;   // SPEC.md 5.3: at most 20 keys, 120 for config_snapshot
                    break;
                }

                p->setProperty (item.key, item.value);
            }

            o->setProperty ("props", juce::var (p));
        }

        setIfNotEmpty (*o, "version", version);
        setIfNotEmpty (*o, "os_version", osVersion());
        setIfNotEmpty (*o, "host", host);
        setIfNotEmpty (*o, "host_version", host.isNotEmpty() ? hostVersion : juce::String());
        setIfNotEmpty (*o, "format", toString (format));
        setIfNotEmpty (*o, "channel", channel);

        return event;
    }

    juce::var makeContextLocked() const
    {
        auto* o = new juce::DynamicObject();
        juce::var context (o);

        o->setProperty ("product", product);
        o->setProperty ("kind", toString (options.kind));
        setIfNotEmpty (*o, "version", version);
        o->setProperty ("install_id", installId);
        o->setProperty ("os", osName());
        setIfNotEmpty (*o, "os_version", osVersion());
        setIfNotEmpty (*o, "language", options.sendLanguage ? systemLanguage() : juce::String());
        setIfNotEmpty (*o, "host", host);
        setIfNotEmpty (*o, "host_version", host.isNotEmpty() ? hostVersion : juce::String());
        setIfNotEmpty (*o, "format", toString (format));
        setIfNotEmpty (*o, "channel", channel);

        return context;
    }

    //==============================================================================
    void loadInstall()
    {
        const juce::ScopedLock il (installLock);
        const auto values = readKeyValues (installFile);

        stored = consentFromString (values["consent"]);
        ownInstallId = values["install_id"];

        if (! isInstallId (ownInstallId))
        {
            ownInstallId = makeInstallId();
            saveInstall();

            // If another process made one in the same instant, the one on disk is the one to keep.
            const auto onDisk = readKeyValues (installFile)["install_id"];

            if (isInstallId (onDisk))
                ownInstallId = onDisk;
        }

        // An Install ID a host supplied (SPEC.md 9, H2) is used as it is and is never written to disk.
        installId = isInstallId (options.installIdFromHost) ? options.installIdFromHost : ownInstallId;
    }

    void saveInstall()
    {
        const juce::ScopedLock il (installLock);
        auto values = readKeyValues (installFile);

        if (! isInstallId (values["install_id"]))
            values.set ("install_id", ownInstallId);

        {
            const juce::ScopedLock sl (lock);
            values.set ("consent", consentToString (stored));
        }

        writeKeyValues (installFile, values);
    }

    void setState (const juce::String& key, const juce::String& value)
    {
        const juce::ScopedLock sl (stateLock);

        if (value.isEmpty())
            state.remove (juce::StringRef (key));
        else
            state.set (key, value);
    }

    void saveState()
    {
        const juce::ScopedLock sl (stateLock);
        writeKeyValues (stateFile, state);
    }

    juce::String getState (const juce::String& key) const
    {
        const juce::ScopedLock sl (stateLock);
        return state[key];
    }

    //==============================================================================
    // Everything below runs on the client's own thread.

    void run() override
    {
        startUp();

        auto nextSend = ms() + options.timing.firstSendSeconds * 1000.0;
        auto nextBeat = ms() + options.timing.heartbeatSeconds * 1000.0;

        while (! threadShouldExit())
        {
            auto due = juce::jmin (nextSend, nextBeat);

            {
                const juce::ScopedLock sl (lock);

                if (! pending.isEmpty())
                    due = juce::jmin (due, pendingSince + options.timing.writeDelayMs);
            }

            if (! (purgeRequested || sendRequested || markerDirty))
                wait ((int) juce::jlimit (1.0, 60000.0, due - ms()));

            if (threadShouldExit())
                break;

            if (purgeRequested && ! purge())
                wait (250);

            writePending (false);
            flushNotes();

            if (ms() >= nextBeat || markerDirty.exchange (false))
            {
                writeMarker();
                nextBeat = ms() + options.timing.heartbeatSeconds * 1000.0;
            }

            const auto scheduled = ms() >= nextSend;
            const auto enoughWaiting = queued >= options.timing.sendWhenQueued && ms() >= holdUntil;

            if (sendRequested.exchange (false) || scheduled || enoughWaiting)
            {
                writePending (true);
                sendCycle();
                flushNotes();

                if (scheduled)
                    nextSend = ms() + options.timing.intervalSeconds * 1000.0;
            }
        }

        if (purgeRequested)
            purge();

        writePending (true);
        flushNotes();
    }

    void startUp()
    {
        {
            const ScopedFileLock fl (*fileLock, 5000);

            if (fl.held)
            {
                reconcileConsent();
                reportDeadRuns();
            }
        }

        beganAt = nowSeconds();
        writeMarker();
        queued = readQueueLines (queueFile).size();
        flushNotes();
    }

    /** Brings the queue in line with a consent choice that changed while this product was not looking:
        another product of the same developer, an installer, or a run that ended before its purge. */
    void reconcileConsent()
    {
        Consent effective;

        {
            const juce::ScopedLock sl (lock);
            effective = effectiveLocked();
        }

        const auto known = getState ("last_consent").isNotEmpty();
        const auto last = consentFromString (getState ("last_consent"));

        if (getState ("purge_pending") == "1" || (effective == Consent::denied && known && last != Consent::denied))
        {
            purgeHoldingFileLock();
        }
        else if (effective == Consent::denied)
        {
            keepOnlyOptOut();
        }
        else if (effective == Consent::granted && known && last == Consent::denied)
        {
            const juce::ScopedLock sl (lock);

            if (recordingAllowedLocked())
                pushLocked (makeEventLocked ("opt_in", nowSeconds(), {}));
        }

        setState ("last_consent", consentToString (effective));
        saveState();
    }

    bool purge()
    {
        const ScopedFileLock fl (*fileLock, 1000);

        if (! fl.held)
            return false;

        purgeHoldingFileLock();
        return true;
    }

    /** Promise P4: delete everything queued, leave one `opt_out`, send it now. */
    void purgeHoldingFileLock()
    {
        juce::var optOut;

        {
            const juce::ScopedLock sl (lock);
            optOut = makeEventLocked ("opt_out", nowSeconds(), {});
        }

        writeQueueLines (queueFile, { eventToLine (optOut) });
        queued = 1;
        purgeRequested = false;
        holdUntil = 0;

        if (debug)
            say ("the queue is cleared and one opt_out is left to send");

        setState ("purge_pending", {});
        saveState();

        sendRequested = true;
    }

    static bool isOptOut (const juce::String& line)
    {
        juce::var event;
        return juce::JSON::parse (line, event).wasOk() && event["event"].toString() == "opt_out";
    }

    juce::StringArray keepOnlyOptOut()
    {
        auto lines = readQueueLines (queueFile);
        const auto before = lines.size();

        for (int i = lines.size(); --i >= 0;)
            if (! isOptOut (lines[i]))
                lines.remove (i);

        if (lines.size() != before)
            writeQueueLines (queueFile, lines);

        return lines;
    }

    /** Moves what callers handed over into the queue file (rule C2), dropping the oldest past the cap (C4). */
    void writePending (bool now)
    {
        {
            const juce::ScopedLock sl (lock);

            if (pending.isEmpty() || (! now && ms() < pendingSince + options.timing.writeDelayMs))
                return;
        }

        const ScopedFileLock fl (*fileLock, now ? 1500 : 250);

        if (! fl.held)
            return;

        juce::Array<juce::var> batch;

        {
            const juce::ScopedLock sl (lock);
            batch.swapWith (pending);
        }

        auto lines = readQueueLines (queueFile);

        for (auto& event : batch)
            lines.add (eventToLine (event));

        if (lines.size() > options.queueCap)
        {
            if (debug)
                say ("dropped the oldest " + juce::String (lines.size() - options.queueCap)
                     + ": the queue holds at most " + juce::String (options.queueCap));

            lines.removeRange (0, lines.size() - options.queueCap);
        }

        writeQueueLines (queueFile, lines);
        queued = lines.size();
    }

    //==============================================================================
    /** Another process, or the installer, may have changed the choice on disk since this one last looked. */
    void syncConsentFromDisk()
    {
        const juce::ScopedLock il (installLock);
        const auto values = readKeyValues (installFile);

        if (! values.containsKey ("consent"))
            return;

        const auto onDisk = consentFromString (values["consent"]);

        {
            const juce::ScopedLock sl (lock);

            if (onDisk == stored)
                return;

            const auto before = effectiveLocked();
            stored = onDisk;
            consentChangedLocked (before, effectiveLocked());
        }

        saveState();
    }

    struct Batch
    {
        juce::String body;
        int lines = 0;     // how many queue lines it used up, broken ones included
        int events = 0;
    };

    /** SPEC.md 5.6: at most 25 events and 64 KB for each request. */
    Batch buildBatch (const juce::StringArray& lines) const
    {
        const auto maxBytes = (size_t) 60000;

        juce::var context;

        {
            const juce::ScopedLock sl (lock);
            context = makeContextLocked();
        }

        static const char* const contextFields[] = { "version", "os_version", "host", "host_version", "format", "channel" };

        Batch batch;
        juce::Array<juce::var> events;
        size_t bytes = 0;

        for (auto& line : lines)
        {
            if (batch.events >= 25)
                break;

            juce::var event;

            if (juce::JSON::parse (line, event).failed() || event.getDynamicObject() == nullptr
                || ! isName (event["event"].toString()) || ! (event["ts"].isInt() || event["ts"].isInt64()))
            {
                ++batch.lines;   // a line that cannot be read is dropped, not sent
                continue;
            }

            // A field that matches the batch context says nothing new, so it stays out of the event.
            for (auto* field : contextFields)
                if (event.hasProperty (field) && event[field] == context[field])
                    event.getDynamicObject()->removeProperty (field);

            const auto size = juce::JSON::toString (event, true).getNumBytesAsUTF8();

            if (size > maxBytes)
            {
                ++batch.lines;   // too large for any request
                continue;
            }

            if (bytes + size > maxBytes && batch.events > 0)
                break;

            bytes += size;
            events.add (event);
            ++batch.lines;
            ++batch.events;
        }

        if (batch.events > 0)
        {
            auto* root = new juce::DynamicObject();
            juce::var body (root);

            root->setProperty ("spec", specVersion);
            root->setProperty ("context", context);
            root->setProperty ("events", events);

            batch.body = juce::JSON::toString (body, true);
        }

        return batch;
    }

    /** One POST. Returns the HTTP status, or 0 when there was no answer. */
    int post (const juce::String& body)
    {
        // The body goes as it is. The address is not parsed, so a query string in a remote stays in the address.
        const auto url = juce::URL::createWithoutParsing (remote.url).withPOSTData (body);

        juce::WebInputStream stream (url, true);

        // The last two are fixed on purpose. Left alone, the operating system's HTTP stack fills them in with
        // the name of the host program and the person's language settings, and neither belongs in a request.
        stream.withExtraHeaders ("Content-Type: application/json\r\n"
                                 "Accept: application/json\r\n"
                                 "User-Agent: opa-juce/" + juce::String (specVersion) + "\r\n"
                                 "Accept-Language: en")
              .withConnectionTimeout (options.timing.connectTimeoutMs)
              .withNumRedirectsToFollow (0);   // SPEC.md 6.1: one address and no other

        {
            const juce::ScopedLock sl (lock);
            inFlight = &stream;
        }

        const auto connected = ! threadShouldExit() && stream.connect (nullptr);
        const auto status = connected ? stream.getStatusCode() : 0;

        {
            const juce::ScopedLock sl (lock);
            inFlight = nullptr;
        }

        return status;
    }

    void report (int status, int events, bool removed) const
    {
        if (debug)
            say ("sent " + juce::String (events) + (events == 1 ? " event to " : " events to ") + remote.host + ": "
                 + (status == 0 ? juce::String ("no answer") : "status " + juce::String (status))
                 + (status == 410 ? ". The remote is retired: the queue is cleared and nothing more is sent"
                    : removed     ? ", removed from the queue"
                                  : ", kept for the next send"));

        if (options.onSend != nullptr)
            options.onSend ({ status, events, removed });
    }

    /** Rule C3 and SPEC.md 5.7. */
    void sendCycle()
    {
        // Rule C1 and promise P7: sending belongs to this thread and to no other.
        jassert (juce::Thread::getCurrentThread() == this);
        jassert (! juce::MessageManager::existsAndIsCurrentThread());

        // A floor between sends that the queue size asks for, whatever happens below.
        holdUntil = ms() + 30000.0;

        const ScopedFileLock fl (*fileLock, 3000);

        if (! fl.held)
            return;

        syncConsentFromDisk();

        if (purgeRequested)
            purgeHoldingFileLock();

        sendRequested = false;

        auto denied = false;

        {
            const juce::ScopedLock sl (lock);

            if (retired || doNotTrack)
                return;

            denied = effectiveLocked() == Consent::denied;
        }

        for (int request = 0; request < 40 && ! threadShouldExit(); ++request)
        {
            // While denied, the single `opt_out` is the only thing that may travel (SPEC.md 4.3).
            auto lines = denied ? keepOnlyOptOut() : readQueueLines (queueFile);
            queued = lines.size();

            if (lines.isEmpty())
                break;

            const auto batch = buildBatch (lines);

            if (batch.events == 0)
            {
                lines.removeRange (0, batch.lines);
                writeQueueLines (queueFile, lines);
                queued = lines.size();
                continue;
            }

            const auto status = post (batch.body);

            if (threadShouldExit())
                break;

            if (status == 410)
            {
                // Retired: stop for good and clear the queue.
                writeQueueLines (queueFile, {});
                queued = 0;

                {
                    const juce::ScopedLock sl (lock);
                    retired = true;
                    pending.clear();
                    held.clear();
                }

                setState ("retired_remote", remote.url);
                saveState();
                report (status, batch.events, true);
                break;
            }

            if (status == 202 || status == 400 || status == 422)
            {
                // Stored, or malformed and never to be retried: either way those events leave the queue.
                lines.removeRange (0, batch.lines);
                writeQueueLines (queueFile, lines);
                queued = lines.size();
                report (status, batch.events, true);

                if (lines.isEmpty())
                    break;

                wait (300);
                continue;
            }

            // 429, anything else, or no answer: keep the batch for the next scheduled send.
            holdUntil = ms() + options.timing.intervalSeconds * 1000.0;
            report (status, batch.events, false);
            break;
        }
    }

    //==============================================================================
    // Rule C9. No handler is installed anywhere. A marker file is written when a run starts, refreshed now and
    // then, and deleted on a clean exit. A marker whose process is gone means that run died.

    void writeMarker()
    {
        if (! options.reportCrashes)
            return;

        if (markerFile == juce::File())
            markerFile = productDir.getChildFile ("run-" + juce::String (currentProcessId()) + "-"
                                                    + juce::String::toHexString (juce::Random().nextInt()) + ".marker");

        juce::StringPairArray values;
        values.set ("pid", juce::String (currentProcessId()));
        values.set ("start", juce::String (beganAt));
        values.set ("beat", juce::String (nowSeconds()));
        values.set ("version", version);

        {
            const juce::ScopedLock sl (lock);
            values.set ("stage", stage);
        }

        writeKeyValues (markerFile, values);
    }

    void reportDeadRuns()
    {
        if (! options.reportCrashes)
            return;

        for (auto& file : productDir.findChildFiles (juce::File::findFiles, false, "run-*.marker"))
        {
            const auto values = readKeyValues (file);
            const auto pid = values["pid"].getIntValue();

            if (pid != currentProcessId() && isProcessRunning (pid))
                continue;   // a run that is still going in another process

            const auto start = values["start"].getLargeIntValue();
            const auto beat = values["beat"].getLargeIntValue();

            file.deleteFile();

            if (start <= 0 || beat < start)
                continue;

            Props props;
            props.number ("seconds", (juce::int64) (beat - start));
            props.text ("reason", "unknown");

            if (values["stage"].isNotEmpty())
                props.text ("stage", Label::own (values["stage"]));   // written by setStage, which takes a Label

            const juce::ScopedLock sl (lock);

            if (! recordingAllowedLocked())
                continue;

            auto event = makeEventLocked ("crashed", beat, props);

            // The crash belongs to the version that was running, which may not be this one.
            if (isVersion (values["version"]))
                event.getDynamicObject()->setProperty ("version", values["version"]);

            pushLocked (std::move (event));
        }
    }

    //==============================================================================
    const juce::String product;
    Options options;
    const bool debug;
    CheckedRemote remote;
    juce::String problem;
    bool usable = false;

    juce::File productDir, installFile, stateFile, queueFile, markerFile;
    std::unique_ptr<juce::InterProcessLock> fileLock;

    juce::String installId, ownInstallId, version, channel;
    bool doNotTrack = false;

    juce::CriticalSection installLock;   // guards the install file. Taken before `lock`, never after it.
    juce::CriticalSection lock;          // guards everything down to `inFlight`
    Consent stored = Consent::unset;
    std::optional<Consent> hostConsent;
    bool retired = false;
    juce::String host, hostVersion, stage;
    Format format = Format::none;
    juce::Array<juce::var> pending;
    double pendingSince = 0;
    std::vector<Held> held;
    std::map<juce::String, juce::int64> lastSeen;
    juce::WebInputStream* inFlight = nullptr;
    juce::StringArray notes;             // lines of dev mode that wait for `lock` to be free

    juce::CriticalSection stateLock;   // guards `state`. Taken after `lock`, never before it.
    juce::StringPairArray state;

    std::atomic<bool> purgeRequested { false }, sendRequested { false }, markerDirty { false };
    std::atomic<int> queued { 0 };

    // Used by the client's thread only.
    double holdUntil = 0;
    juce::int64 beganAt = 0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (Core)
};

} // namespace opa::detail
