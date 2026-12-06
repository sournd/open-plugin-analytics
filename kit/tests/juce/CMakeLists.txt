# The console test for the JUCE client. It is driven by ../juce.test.mjs.
#
#   cmake -S kit/tests/juce -B kit/tests/juce/build -DOPA_JUCE_PATH=/path/to/JUCE
#   cmake --build kit/tests/juce/build
#
# OPA_JUCE_PATH is a JUCE checkout (version 7 or 8). Nothing is downloaded.

cmake_minimum_required(VERSION 3.22)
project(OpaJuceTest VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(OPA_JUCE_PATH "" CACHE PATH "A JUCE checkout")

if(NOT EXISTS "${OPA_JUCE_PATH}/CMakeLists.txt")
    message(FATAL_ERROR "Set -DOPA_JUCE_PATH to a JUCE checkout.")
endif()

add_subdirectory("${OPA_JUCE_PATH}" juce EXCLUDE_FROM_ALL)
juce_add_module("${CMAKE_CURRENT_SOURCE_DIR}/../../juce/opa")

juce_add_console_app(OpaJuceTest PRODUCT_NAME "opa-juce-test" NEEDS_CURL TRUE)
target_sources(OpaJuceTest PRIVATE main.cpp)
juce_generate_juce_header(OpaJuceTest)

target_compile_definitions(OpaJuceTest PRIVATE
    JUCE_WEB_BROWSER=0
    JUCE_STANDALONE_APPLICATION=1
    JUCE_MODAL_LOOPS_PERMITTED=1)

# juce_analytics and juce_audio_processors are here only to compile and run the two optional headers.
# The client itself needs juce_core and juce_events.
target_link_libraries(OpaJuceTest PRIVATE
    opa
    juce::juce_core
    juce::juce_events
    juce::juce_analytics
    juce::juce_audio_processors
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags)
