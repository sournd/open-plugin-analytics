/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    Fills `host` and `format` for a plugin. Compiled only when juce_audio_processors is in the project.
*/

#pragma once

namespace opa
{

inline Format formatFor (juce::AudioProcessor::WrapperType type)
{
    switch (type)
    {
        case juce::AudioProcessor::wrapperType_VST3:          return Format::vst3;
        case juce::AudioProcessor::wrapperType_AudioUnit:
        case juce::AudioProcessor::wrapperType_AudioUnitv3:   return Format::au;
        case juce::AudioProcessor::wrapperType_AAX:           return Format::aax;
        case juce::AudioProcessor::wrapperType_LV2:           return Format::lv2;
        case juce::AudioProcessor::wrapperType_Standalone:    return Format::standalone;
        case juce::AudioProcessor::wrapperType_Undefined:
        case juce::AudioProcessor::wrapperType_VST:
        case juce::AudioProcessor::wrapperType_Unity:
        default:                                              break;
    }

    return Format::none;
}

/**
    Sets `format` from the wrapper this build was loaded as, and `host` from JUCE's own name for the host.

    JUCE works the host out from the name of the program that loaded the plugin and returns one of its own
    fixed labels ("Reaper", "Ableton Live 11"), or "Unknown". Nothing about the person or the machine is read.
    The host's version number is not something JUCE knows, so `hostVersion` is left for you to fill.
*/
inline void describeHost (Options& options)
{
    options.format = formatFor (juce::PluginHostType::getPluginLoadedAs());

    if (options.format == Format::standalone)
    {
        options.host = "standalone";
        return;
    }

    const juce::String described (juce::PluginHostType().getHostDescription());

    if (described.isNotEmpty() && described != "Unknown")
        options.host = described;
}

} // namespace opa
