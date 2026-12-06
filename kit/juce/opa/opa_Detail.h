/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    Small helpers: the patterns of SPEC.md 5.2 and 5.3, the Install ID, the remote check and the files on disk.
*/

#pragma once

namespace opa::detail
{

// Defined in opa.cpp.
int currentProcessId();
bool isProcessRunning (int pid);

//==============================================================================
inline juce::int64 nowSeconds()                              { return juce::Time::currentTimeMillis() / 1000; }

inline bool isLowerOrDigit (juce::juce_wchar c) noexcept     { return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'); }

/** ^[a-z0-9][a-z0-9-]{0,63}$ */
inline bool isSlug (const juce::String& s)
{
    if (s.isEmpty() || s.length() > 64 || ! isLowerOrDigit (s[0]))
        return false;

    for (auto c : s)
        if (! (isLowerOrDigit (c) || c == '-'))
            return false;

    return true;
}

/** ^[a-z][a-z0-9_]{0,63}$ : event names and prop keys. */
inline bool isName (const juce::String& s)
{
    if (s.isEmpty() || s.length() > 64 || ! (s[0] >= 'a' && s[0] <= 'z'))
        return false;

    for (auto c : s)
        if (! (isLowerOrDigit (c) || c == '_'))
            return false;

    return true;
}

/** Turns a host's own name into a slug: "REAPER" to "reaper", "Ableton Live 12" to "ableton-live-12". */
inline juce::String slugify (const juce::String& text)
{
    juce::String out;
    bool dash = false;

    for (auto c : text.toLowerCase())
    {
        if (isLowerOrDigit (c))
        {
            if (dash && out.isNotEmpty())
                out << '-';

            out << juce::String::charToString (c);
            dash = false;
        }
        else
        {
            dash = true;
        }
    }

    return out.substring (0, 64).trimCharactersAtEnd ("-");
}

/** Makes any name fit the event and key pattern, or returns an empty string when nothing is left. */
inline juce::String nameify (const juce::String& text)
{
    juce::String out;

    for (auto c : text.trim().toLowerCase())
    {
        if (isLowerOrDigit (c))
            out << juce::String::charToString (c);
        else if (out.isNotEmpty() && ! out.endsWithChar ('_'))
            out << '_';
    }

    out = out.trimCharactersAtEnd ("_").substring (0, 64);
    return isName (out) ? out : juce::String();
}

/** A version string is the developer's own: digits, letters, dots, plus, minus and underscore, up to 32. */
inline bool isVersion (const juce::String& s)
{
    if (s.isEmpty() || s.length() > 32)
        return false;

    for (auto c : s)
        if (! (juce::CharacterFunctions::isLetterOrDigit (c) || c == '.' || c == '+' || c == '-' || c == '_') || c > 127)
            return false;

    return true;
}

/** A random version 4 UUID, lowercase (SPEC.md 5.4). */
inline bool isInstallId (const juce::String& s)
{
    if (s.length() != 36)
        return false;

    for (int i = 0; i < 36; ++i)
    {
        const auto c = s[i];

        if (i == 8 || i == 13 || i == 18 || i == 23)
        {
            if (c != '-')
                return false;
        }
        else if (! ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
        {
            return false;
        }
    }

    return s[14] == '4' && (s[19] == '8' || s[19] == '9' || s[19] == 'a' || s[19] == 'b');
}

/** Sixteen bytes from the operating system's random source. Nothing about the machine goes in. */
inline juce::String makeInstallId()
{
    std::random_device device;
    juce::uint8 bytes[16];

    for (auto& b : bytes)
        b = (juce::uint8) (device() & 0xff);

    bytes[6] = (juce::uint8) ((bytes[6] & 0x0f) | 0x40);
    bytes[8] = (juce::uint8) ((bytes[8] & 0x3f) | 0x80);

    const auto hex = juce::String::toHexString (bytes, 16, 0).toLowerCase();

    return hex.substring (0, 8) + "-" + hex.substring (8, 12) + "-" + hex.substring (12, 16)
         + "-" + hex.substring (16, 20) + "-" + hex.substring (20, 32);
}

//==============================================================================
struct CheckedRemote
{
    juce::String url;       /**< Empty when the remote was refused. */
    juce::String host;      /**< The host name, for the readout of promise P5. */
    juce::String problem;   /**< Why it was refused. */
};

/** SPEC.md 6.1: HTTPS, or plain HTTP on localhost, 127.0.0.1 or [::1] and nowhere else. */
inline CheckedRemote checkRemote (const juce::String& candidate)
{
    const auto url = candidate.trim();
    const auto secure = url.startsWithIgnoreCase ("https://");

    if (! secure && ! url.startsWithIgnoreCase ("http://"))
        return { {}, {}, "The remote must be an https:// address." };

    if (url.length() > 2000 || url.containsAnyOf (" \t\r\n\"<>\\^`{|}"))
        return { {}, {}, "The remote is not a valid address." };

    const auto rest = url.fromFirstOccurrenceOf ("://", false, false);
    const auto authority = rest.substring (0, [&rest]
    {
        auto end = rest.indexOfAnyOf ("/?#");
        return end < 0 ? rest.length() : end;
    }());

    if (authority.isEmpty() || authority.containsChar ('@'))
        return { {}, {}, "The remote is not a valid address." };

    juce::String host;

    if (authority.startsWithChar ('['))
    {
        const auto close = authority.indexOfChar (']');

        if (close < 0)
            return { {}, {}, "The remote is not a valid address." };

        host = authority.substring (0, close + 1).toLowerCase();
    }
    else
    {
        host = authority.upToFirstOccurrenceOf (":", false, false).toLowerCase();
    }

    if (host.isEmpty())
        return { {}, {}, "The remote is not a valid address." };

    const auto local = host == "localhost" || host == "127.0.0.1" || host == "[::1]";

    if (! secure && ! local)
        return { {}, {}, "Plain HTTP is allowed only for localhost, 127.0.0.1 and [::1]." };

    return { url, host, {} };
}

//==============================================================================
/** The files the clients share use plain `key=value` lines, so a shell script can read and write them too. */
inline juce::StringPairArray readKeyValues (const juce::File& file)
{
    juce::StringPairArray out;

    if (! file.existsAsFile() || file.getSize() > 65536)
        return out;

    for (auto& line : juce::StringArray::fromLines (file.loadFileAsString()))
    {
        const auto eq = line.indexOfChar ('=');

        if (eq > 0)
            out.set (line.substring (0, eq).trim(), line.substring (eq + 1).trim());
    }

    return out;
}

inline bool writeKeyValues (const juce::File& file, const juce::StringPairArray& values)
{
    juce::String text;

    for (auto& key : values.getAllKeys())
        text << key << "=" << values[key].removeCharacters ("\r\n") << "\n";

    file.getParentDirectory().createDirectory();
    return file.replaceWithText (text, false, false, "\n");
}

inline juce::String consentToString (Consent c)
{
    return c == Consent::granted ? "granted" : c == Consent::denied ? "denied" : "unset";
}

inline Consent consentFromString (const juce::String& s)
{
    return s == "granted" ? Consent::granted : s == "denied" ? Consent::denied : Consent::unset;
}

inline const char* toString (Kind k)
{
    switch (k)
    {
        case Kind::plugin:     return "plugin";
        case Kind::addon:      return "addon";
        case Kind::app:        return "app";
        case Kind::installer:  return "installer";
    }

    return "plugin";
}

inline const char* toString (Format f)
{
    switch (f)
    {
        case Format::vst3:        return "vst3";
        case Format::au:          return "au";
        case Format::aax:         return "aax";
        case Format::clap:        return "clap";
        case Format::lv2:         return "lv2";
        case Format::standalone:  return "standalone";
        case Format::addon:       return "addon";
        case Format::none:        break;
    }

    return "";
}

inline const char* osName()
{
   #if JUCE_IOS
    return "ios";
   #elif JUCE_MAC
    return "macos";
   #elif JUCE_WINDOWS
    return "windows";
   #elif JUCE_ANDROID
    return "android";
   #else
    return "linux";
   #endif
}

/** A version string only (SPEC.md 5.2). Never the machine's name. */
inline juce::String osVersion()
{
    auto name = juce::SystemStats::getOperatingSystemName().trim();

    if (name.startsWith ("Mac OSX "))
        name = "macOS " + name.fromFirstOccurrenceOf ("Mac OSX ", false, false);

    return name.substring (0, 64);
}

/** The system's main language as two lowercase letters (SPEC.md 5.2), or nothing when it is not that. */
inline juce::String systemLanguage()
{
    auto code = juce::SystemStats::getUserLanguage().trim().toLowerCase().substring (0, 3);

    if (code.length() == 2 && code.containsOnly ("abcdefghijklmnopqrstuvwxyz"))
        return code;

    return {};
}

/** The per-user folder the clients keep their files under, before the developer's own folder. */
inline juce::File defaultDataRoot()
{
    auto root = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory);

   #if JUCE_MAC || JUCE_IOS
    root = root.getChildFile ("Application Support");
   #endif

    return root;
}

//==============================================================================
/** The queue file: one JSON event to a line. */
inline juce::StringArray readQueueLines (const juce::File& file)
{
    juce::StringArray lines;

    if (file.existsAsFile())
    {
        lines = juce::StringArray::fromLines (file.loadFileAsString());
        lines.removeEmptyStrings (true);
    }

    return lines;
}

inline bool writeQueueLines (const juce::File& file, const juce::StringArray& lines)
{
    if (lines.isEmpty())
        return ! file.existsAsFile() || file.deleteFile();

    file.getParentDirectory().createDirectory();
    return file.replaceWithText (lines.joinIntoString ("\n") + "\n", false, false, "\n");
}

inline juce::String eventToLine (const juce::var& event)
{
    return juce::JSON::toString (event, true).removeCharacters ("\r\n");
}

} // namespace opa::detail

//==============================================================================
namespace opa
{

inline Props& Props::put (const Label& key, juce::var value)
{
    const auto& name = key.toString();

    if (! detail::isName (name))
    {
        jassertfalse;   // prop keys match ^[a-z][a-z0-9_]{0,63}$
        return *this;
    }

    for (auto& item : items)
    {
        if (item.key == name)
        {
            item.value = std::move (value);
            return *this;
        }
    }

    items.push_back ({ name, std::move (value) });
    return *this;
}

} // namespace opa
