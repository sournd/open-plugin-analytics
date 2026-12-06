/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    For a product that already logs through juce::Analytics. Compiled only when the juce_analytics module is in
    the project.
*/

#pragma once

namespace opa
{

/**
    Says which text values logged through juce::Analytics may travel.

    juce::Analytics hands every parameter over as a string, with nothing to say where it came from. So a text
    value is sent only when you have listed it for its key, or stated that every value logged under that key is
    one you wrote. Any other text becomes `other` (promise P2). Numbers and true/false always pass.
*/
struct AnalyticsRules
{
    /** Text logged under this key travels when it is on the list. */
    AnalyticsRules& allow (const Label& key, const Allowed& values)
    {
        listed[key.toString()] = values;
        return *this;
    }

    /** States that every value your code logs under this key is text you wrote. */
    AnalyticsRules& allowAnyValueFor (const Label& key)
    {
        trusted.insert (key.toString());
        return *this;
    }

    std::map<juce::String, Allowed> listed;
    std::set<juce::String> trusted;
};

/**
    Add it beside the destinations you already have:

        juce::Analytics::getInstance()->addDestination (new opa::JuceAnalyticsDestination (client, rules));

    Event names and parameter keys are made to fit the standard's pattern ("Preset Loaded" becomes
    "preset_loaded"). The user ID and the user properties of juce::Analytics are never sent (promise P1).
*/
class JuceAnalyticsDestination final : public juce::AnalyticsDestination
{
public:
    JuceAnalyticsDestination (const Client& clientToUse, AnalyticsRules rulesToUse = {})
        : client (clientToUse), rules (std::move (rulesToUse))
    {
    }

    void logEvent (const AnalyticsEvent& event) override
    {
        const auto name = detail::nameify (event.name);

        if (name.isEmpty())
            return;

        Props props;
        const auto& keys = event.parameters.getAllKeys();
        const auto& values = event.parameters.getAllValues();

        for (int i = 0; i < keys.size() && props.size() < 20; ++i)
        {
            const auto key = detail::nameify (keys[i]);

            if (key.isEmpty())
                continue;

            const auto label = Label::own (key);   // a parameter key is written at the call site
            const auto value = values[i].trim();

            if (value == "true" || value == "false")
                props.flag (label, value == "true");
            else if (looksLikeNumber (value))
                props.number (label, value.getDoubleValue());
            else if (rules.trusted.count (key) > 0)
                props.text (label, Label::own (value));
            else if (const auto found = rules.listed.find (key); found != rules.listed.end())
                props.text (label, found->second.pick (value, Label::other()));
            else
                props.text (label, Label::other());
        }

        client.track (Label::own (name), props);
    }

    Client& getClient() noexcept    { return client; }

private:
    static bool looksLikeNumber (const juce::String& s)
    {
        return s.isNotEmpty() && s.length() <= 24 && s.containsOnly ("0123456789.-") && s.containsAnyOf ("0123456789")
            && s.indexOfChar (1, '-') < 0 && s.indexOfChar ('.') == s.lastIndexOfChar ('.');
    }

    Client client;
    AnalyticsRules rules;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (JuceAnalyticsDestination)
};

} // namespace opa
