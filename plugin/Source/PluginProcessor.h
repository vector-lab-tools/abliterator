// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// The instrument: a stereo output with no input. Each audio block it pulls the engine's
// 48 kHz frames from the ring, converts them to the host's rate, and writes them out. It also
// raises plugin_alive, writes host_rate, and passes the host transport's play state to the
// engine through host_playing.

#pragma once

#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_audio_basics/juce_audio_basics.h>

#include "Ring.h"

#include <vector>

namespace abliterator
{

class AbliteratorProcessor : public juce::AudioProcessor
{
public:
    AbliteratorProcessor();
    ~AbliteratorProcessor() override;

    void prepareToPlay (double sampleRate, int maximumExpectedSamplesPerBlock) override;
    void releaseResources() override;
    bool isBusesLayoutSupported (const BusesLayout& layouts) const override;

    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
    using AudioProcessor::processBlock;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override { return true; }

    const juce::String getName() const override { return JucePlugin_Name; }
    bool acceptsMidi() const override { return true; }
    bool producesMidi() const override { return false; }
    bool isMidiEffect() const override { return false; }
    double getTailLengthSeconds() const override { return 0.0; }

    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return {}; }
    void changeProgramName (int, const juce::String&) override {}

    // The state is the window's size only: the sound's settings live in the engine and its page.
    void getStateInformation (juce::MemoryBlock&) override;
    void setStateInformation (const void*, int) override;

    Ring& getRing() noexcept { return ring; }

    // The editor's size and the page's zoom, kept between openings of the window and with the
    // plugin's state. Read and written on the message thread only.
    int editorWidth = 1280, editorHeight = 820;
    double zoom = 1.0;

    // The zoom chosen, kept with the state and as the starting zoom of new instances.
    void setZoom (double z);

    static constexpr double kZoomMin = 0.5, kZoomMax = 1.5, kZoomStep = 0.1;

private:
    // Output frames handled per pass through the resampler. Host blocks longer than this are
    // processed in several passes, so the staging buffers have a fixed size.
    static constexpr int kChunkFrames = 512;

    // Length of the fade to silence on an underrun and of the fade back in, in 48 kHz frames (3 ms).
    static constexpr int kFadeFrames = 144;

    void renderChunk (Ring::AudioBlock&, float* outL, float* outR, int numFrames, bool& starved) noexcept;
    void shapeStaging (int got, int needed) noexcept;
    int inputFramesFor (int numOutputFrames) noexcept;

    Ring ring;

    double hostRate = 48000.0;
    double speedRatio = 1.0;   // 48 kHz frames consumed per host frame
    bool resampling = false;

    juce::WindowedSincInterpolator interpolatorL, interpolatorR;

    // The resampler's position between input frames, tracked here with the same arithmetic as
    // juce::GenericInterpolator so that the exact number of 48 kHz frames each pass consumes is
    // known before the ring is read.
    double interpolatorPhase = 1.0;

    // 48 kHz frames pulled from the ring for one pass, sized in prepareToPlay.
    std::vector<float> stagingL, stagingR;

    // Underrun fade state, in the 48 kHz domain.
    float heldL = 0.0f, heldR = 0.0f;     // last frame played before a shortfall
    int starvedFrames = kFadeFrames;      // frames since the shortfall began; at kFadeFrames the tail is silent
    float fadeInGain = 0.0f;              // gain on real frames after a shortfall, rising to 1

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (AbliteratorProcessor)
};

} // namespace abliterator
