/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
*/

#pragma once

namespace opa
{

/** The spec version this client follows. */
inline constexpr const char* specVersion = "0.1";

/** The hosted receiver the kit points at unless you give it your own. */
inline constexpr const char* hostedRemoteBase = "https://audiopluginanalytics.com/in/";

//==============================================================================
/** SPEC.md 4.1. */
enum class Consent { unset, granted, denied };

/** SPEC.md 4.2. The strict one is the default. */
enum class ConsentModel { optIn, notice };

enum class Kind { plugin, addon, app, installer };

enum class Format { none, vst3, au, aax, clap, lv2, standalone, addon };

enum class TrialEnd { expired, activated, other };

/** SPEC.md 4.3: one developer may share one consent choice and one Install ID across their own products. */
enum class Sharing
{
    perProduct,                  /**< Each product keeps its own Install ID and its own consent choice. */
    acrossDeveloperProducts      /**< Every product with the same `developer` folder shares both. */
};

//==============================================================================
/** Where events go: one URL, set by the developer (SPEC.md 6.1). */
struct Remote
{
    juce::String url;
};

/** The hosted receiver at audiopluginanalytics.com, addressed by your project key. */
inline Remote hosted (const juce::String& projectKey)
{
    for (auto c : projectKey)
        if (! (juce::CharacterFunctions::isLetterOrDigit (c) || c == '-' || c == '_') || c > 127)
            return {};

    return projectKey.isEmpty() ? Remote {} : Remote { juce::String (hostedRemoteBase) + projectKey };
}

/** Your own receiver. HTTPS, or plain HTTP on localhost, 127.0.0.1 or [::1] only. */
inline Remote remote (const juce::String& url)
{
    return { url.trim() };
}

//==============================================================================
/**
    A text value the developer wrote (promise P2).

    A Label builds from a string literal and from nothing else, so a `juce::String` that came from a file, a
    text box or the host does not convert to one by accident. When you hold a runtime string that really is
    yours (a factory preset name read from your own bundle), either pass it through an `Allowed` list or say
    so in the code with `Label::own`.
*/
class Label
{
public:
    template <size_t N>
    Label (const char (&literal)[N])  : text (juce::CharPointer_UTF8 (literal)) {}

    /** States that this runtime string was written by the developer. Use it only when that is true. */
    static Label own (const juce::String& textTheDeveloperWrote)   { return Label (textTheDeveloperWrote, 0); }

    /** The placeholders of promise P2. */
    static Label other()      { return Label ("other"); }
    static Label user()       { return Label ("user"); }
    static Label unlisted()   { return Label ("unlisted"); }

    const juce::String& toString() const noexcept   { return text; }

private:
    Label (const juce::String& t, int)  : text (t) {}

    juce::String text;
};

//==============================================================================
/**
    A list of the developer's own strings. `pick` returns the value only when it is on the list, and a
    placeholder when it is not, so a name the person typed can never travel.
*/
class Allowed
{
public:
    Allowed() = default;

    Allowed (std::initializer_list<Label> labels)
    {
        for (auto& l : labels)
            values.insert (l.toString());
    }

    /** For lists you load at runtime from your own bundle: factory preset names, control IDs. */
    static Allowed own (const juce::StringArray& textTheDeveloperWrote)
    {
        Allowed a;

        for (auto& s : textTheDeveloperWrote)
            a.values.insert (s);

        return a;
    }

    void add (const Label& label)                            { values.insert (label.toString()); }
    bool contains (const juce::String& value) const          { return values.count (value) > 0; }

    Label pick (const juce::String& value, const Label& placeholder = Label::other()) const
    {
        return contains (value) ? Label::own (value) : placeholder;
    }

private:
    std::set<juce::String> values;
};

//==============================================================================
/** Event detail: a flat set of text, numbers and flags (SPEC.md 5.3). */
class Props
{
public:
    Props() = default;

    Props& text (const Label& key, const Label& value)       { return put (key, juce::var (value.toString().substring (0, 256))); }
    Props& number (const Label& key, int value)              { return put (key, juce::var (value)); }
    Props& number (const Label& key, juce::int64 value)      { return put (key, juce::var (value)); }
    Props& flag (const Label& key, bool value)               { return put (key, juce::var (value)); }

    Props& number (const Label& key, double value)
    {
        if (! std::isfinite (value))
        {
            jassertfalse;   // a number that is not finite cannot be written as JSON
            return *this;
        }

        return put (key, juce::var (value));
    }

    /** A pointer would turn into `true` without a word. Text goes through `text`. */
    template <typename T> Props& flag (const Label&, T*) = delete;
    template <typename T> Props& number (const Label&, T*) = delete;

    int size() const noexcept                                { return (int) items.size(); }

    struct Item { juce::String key; juce::var value; };
    const std::vector<Item>& getItems() const noexcept       { return items; }

private:
    Props& put (const Label& key, juce::var value);

    std::vector<Item> items;
};

//==============================================================================
/** Holds a burst of the same event to one per key in a window of seconds (rule C5). */
struct Throttle
{
    juce::String key;
    int seconds = 0;

    static Throttle none()                                   { return {}; }
    static Throttle perMinute (const Label& key)             { return { key.toString(), 60 }; }
    static Throttle perHour (const Label& key)               { return { key.toString(), 3600 }; }
};

//==============================================================================
/** What one send attempt did. Handed to `Options::onSend` on the client's own thread. */
struct SendResult
{
    int status = 0;          /**< The HTTP status, or 0 when there was no answer. */
    int events = 0;          /**< How many events the request carried. */
    bool removed = false;    /**< True when those events left the queue (202, 400, 422 or 410). */
};

/** The schedule of rule C3, and the few other timings. The defaults are the ones the spec suggests. */
struct Timing
{
    int firstSendSeconds  = 20;
    int intervalSeconds   = 3600;
    int sendWhenQueued    = 20;
    int connectTimeoutMs  = 8000;
    int heartbeatSeconds  = 60;
    int writeDelayMs      = 1500;
};

/** Everything about a client except the product and the remote. */
struct Options
{
    /** Required. Your own slug, used as a folder name on disk. It is never sent. Two developers must not
        share one, because the Install ID and the consent choice live under it. */
    juce::String developer;

    /** The product's version, up to 32 characters. */
    juce::String version;

    ConsentModel consentModel = ConsentModel::optIn;
    Sharing sharing = Sharing::perProduct;

    Kind kind = Kind::plugin;
    Format format = Format::none;

    /** The host application's own name, or "standalone". The client turns it into a slug. */
    juce::String host;
    juce::String hostVersion;

    /** Where this build was downloaded from, as a slug you choose. It describes the build, never the person. */
    juce::String channel;

    /** Rule C4. When the queue is full the oldest events are dropped first. */
    int queueCap = 500;

    /** Lets the environment variable OPA_REMOTE point a build at a test receiver (SPEC.md 6.1), and lets
        OPA_DEBUG=1 switch `debug` on. */
    bool allowEnvironmentOverride = true;

    /** Dev mode, for your own machines. It does three things:
          - writes one line for each event recorded or refused, and one for each send attempt (see `onLog`);
          - sends `channel` as `dev`, whatever `channel` is set to, so a receiver can tell these runs apart;
          - keeps its files in `<developer>/opa-dev` and not in `<developer>/opa`, so it has an Install ID, a
            consent choice and a queue of its own and never touches those of the released product.
        Consent, DO_NOT_TRACK and everything else work as they always do. Leave it off in a build you ship. */
    bool debug = false;

    /** Where the lines of `debug` go. Left empty, they go to juce::Logger. It is called from the thread that
        records an event and from the client's own thread, never with one of the client's locks held. */
    std::function<void (const juce::String&)> onLog;

    /** Reports `crashed` at the next launch when a run ended without a clean exit (rule C9). */
    bool reportCrashes = true;

    /** Sends the language the system runs in as `language` (SPEC.md 5.2): two letters, such as `en`, never the
        region or the list of languages. Your consent text must say so (SPEC.md 4.3). */
    bool sendLanguage = true;

    /** Sends `launched`, `first_run` and `upgraded` without being asked. */
    bool lifecycleEvents = true;

    /** An Install ID a host gave this developer (SPEC.md 9, H2). Leave empty to let the client make one. */
    juce::String installIdFromHost;

    /** Replaces the per-user data folder. For tests. */
    juce::File dataRoot;

    Timing timing;

    /** Called on the client's own thread after every send attempt. For a debug readout or a test. */
    std::function<void (const SendResult&)> onSend;
};

} // namespace opa
