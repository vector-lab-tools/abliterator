# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later

# The Abliterator plugin: an AU and VST3 instrument that plays the engine's
# output from the ring file described in RING.md into a host track.
#
#   cmake -S plugin -B plugin/build -DCMAKE_BUILD_TYPE=Release
#   cmake --build plugin/build -j

cmake_minimum_required(VERSION 3.22)

# Apple silicon only, macOS 14 or later. These must be set before project().
set(CMAKE_OSX_ARCHITECTURES "arm64" CACHE STRING "Target architecture" FORCE)
set(CMAKE_OSX_DEPLOYMENT_TARGET "14.0" CACHE STRING "Minimum macOS version")

# The plugin carries the same version as the app: the first line of the repo's VERSION file.
set(ABLITERATOR_VERSION_FILE "${CMAKE_CURRENT_SOURCE_DIR}/../VERSION")
if(NOT EXISTS "${ABLITERATOR_VERSION_FILE}")
    message(FATAL_ERROR "No VERSION file at ${ABLITERATOR_VERSION_FILE}")
endif()
file(STRINGS "${ABLITERATOR_VERSION_FILE}" ABLITERATOR_VERSION LIMIT_COUNT 1)
string(STRIP "${ABLITERATOR_VERSION}" ABLITERATOR_VERSION)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${ABLITERATOR_VERSION_FILE}")

project(Abliterator VERSION ${ABLITERATOR_VERSION})

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

# JUCE 8, from a checkout outside the repo. Override with -DJUCE_DIR=/path/to/JUCE.
set(JUCE_DIR "$ENV{HOME}/Projects/tools/JUCE" CACHE PATH "Path to the JUCE 8 source tree")
if(NOT EXISTS "${JUCE_DIR}/CMakeLists.txt")
    message(FATAL_ERROR "JUCE not found at ${JUCE_DIR}. Pass -DJUCE_DIR=/path/to/JUCE.")
endif()
add_subdirectory("${JUCE_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/JUCE")

# Off to build without installing, e.g. while a host has the installed plugin loaded.
option(ABLITERATOR_INSTALL "Copy the built plugins into ~/Library/Audio/Plug-Ins" ON)

juce_add_plugin(Abliterator
    VERSION                   ${PROJECT_VERSION}
    PRODUCT_NAME              "Abliterator"
    COMPANY_NAME              "Vector Lab"
    BUNDLE_ID                 org.vectorlab.abliterator.plugin
    PLUGIN_MANUFACTURER_CODE  Vlab
    PLUGIN_CODE               Ablt
    FORMATS                   AU VST3
    IS_SYNTH                  TRUE
    NEEDS_MIDI_INPUT          TRUE
    NEEDS_MIDI_OUTPUT         FALSE
    IS_MIDI_EFFECT            FALSE
    EDITOR_WANTS_KEYBOARD_FOCUS TRUE
    AU_MAIN_TYPE              kAudioUnitType_MusicDevice
    VST3_CATEGORIES           Instrument Generator
    NEEDS_WEB_BROWSER         TRUE
    NEEDS_CURL                FALSE
    COPY_PLUGIN_AFTER_BUILD   ${ABLITERATOR_INSTALL})

target_sources(Abliterator
    PRIVATE
        Source/Ring.cpp
        Source/PluginProcessor.cpp
        Source/PluginEditor.cpp
        Source/WebZoom.mm)

target_include_directories(Abliterator PRIVATE Source)

target_compile_definitions(Abliterator
    PUBLIC
        JUCE_WEB_BROWSER=1
        JUCE_USE_CURL=0
        JUCE_VST3_CAN_REPLACE_VST2=0
        # AU and VST3 parameter ids are the parameters' indices, so hosts list them in the
        # order they are added (PluginProcessor.cpp, kParamSpecs). Saved automation refers to
        # these ids: the parameters must never be reordered from now on.
        JUCE_FORCE_USE_LEGACY_PARAM_IDS=1)

target_link_libraries(Abliterator
    PRIVATE
        juce::juce_audio_utils
        juce::juce_gui_extra
        juce::juce_audio_processors
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_lto_flags
        juce::juce_recommended_warning_flags)
