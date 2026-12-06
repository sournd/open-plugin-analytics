/*
    Open Plugin Analytics: the JUCE client.
    Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.

    This module follows SPEC.md 0.1, sections 3 to 7.
*/

/*******************************************************************************
 The block below describes the properties of this module, and is read by
 the Projucer and by CMake to automatically generate project code that uses it.

 BEGIN_JUCE_MODULE_DECLARATION

  ID:                 opa
  vendor:             sOURnd
  version:            0.1.0
  name:               Open Plugin Analytics client
  description:        Anonymous usage analytics for audio plugins, sent to a remote the developer chooses.
  website:            https://github.com/sournd/open-plugin-analytics
  license:            Apache-2.0
  minimumCppStandard: 17

  dependencies:       juce_core, juce_events

 END_JUCE_MODULE_DECLARATION

*******************************************************************************/

#pragma once
#define OPA_H_INCLUDED

#include <juce_core/juce_core.h>
#include <juce_events/juce_events.h>

#if JUCE_MODULE_AVAILABLE_juce_analytics
 #include <juce_analytics/juce_analytics.h>
#endif

#if JUCE_MODULE_AVAILABLE_juce_audio_processors
 #include <juce_audio_processors/juce_audio_processors.h>
#endif

#include <atomic>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <set>
#include <vector>

#include "opa_Types.h"
#include "opa_Detail.h"
#include "opa_Core.h"
#include "opa_Client.h"

#if JUCE_MODULE_AVAILABLE_juce_analytics
 #include "opa_JuceAnalyticsDestination.h"
#endif

#if JUCE_MODULE_AVAILABLE_juce_audio_processors
 #include "opa_AudioProcessor.h"
#endif
