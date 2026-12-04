// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

#include "PluginProcessor.h"
#include "PluginEditor.h"

#include <algorithm>
#include <cmath>

namespace abliterator
{

namespace
{
    // ~/Library/Application Support/Abliterator/plugin.settings: the last zoom chosen, for new instances.
    std::unique_ptr<juce::PropertiesFile> openSettings()
    {
        juce::PropertiesFile::Options o;
        o.applicationName = "plugin";
        o.filenameSuffix = "settings";
        o.folderName = "Abliterator";
        o.osxLibrarySubFolder = "Application Support";
        return std::make_unique<juce::PropertiesFile> (o);
    }

    double clampZoom (double z)
    {
        return juce::jlimit (AbliteratorProcessor::kZoomMin, AbliteratorProcessor::kZoomMax, std::round (z * 10.0) / 10.0);
    }
}

AbliteratorProcessor::AbliteratorProcessor()
    : AudioProcessor (BusesProperties().withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
    if (auto settings = openSettings())
        zoom = clampZoom (settings->getDoubleValue ("zoom", 1.0));   // the last zoom chosen; a saved set's own zoom replaces it

    // Latency stays at the default of zero. The engine is a live source with no timeline the
    // host could line up, so there is nothing for delay compensation to move earlier: the ring
    // lead (about 80 ms) and the resampler's delay (about 2 ms) are part of playing live, as
    // with a hardware synth on an audio input. Reporting them would only delay every other
    // track by the same amount.
}

AbliteratorProcessor::~AbliteratorProcessor() = default;

//==============================================================================
void AbliteratorProcessor::prepareToPlay (double sampleRate, int)
{
    hostRate = sampleRate > 0.0 ? sampleRate : 48000.0;
    speedRatio = (double) ring::kSampleRate / hostRate;
    resampling = juce::roundToInt (hostRate) != (int) ring::kSampleRate;

    // Enough 48 kHz frames for one pass of kChunkFrames output frames at this ratio, plus the
    // resampler's carried phase.
    const auto stagingSize = (std::size_t) std::ceil ((double) kChunkFrames * std::max (speedRatio, 1.0)) + 4;
    stagingL.assign (stagingSize, 0.0f);
    stagingR.assign (stagingSize, 0.0f);

    interpolatorL.reset();
    interpolatorR.reset();
    interpolatorPhase = 1.0;

    heldL = heldR = 0.0f;
    starvedFrames = kFadeFrames;
    fadeInGain = 0.0f;
}

void AbliteratorProcessor::releaseResources()
{
    // The audio thread is stopped here, so this thread may take the ring's audio access.
    Ring::AudioBlock block (ring);
    block.setHostPlaying (false);
}

bool AbliteratorProcessor::isBusesLayoutSupported (const BusesLayout& layouts) const
{
    return layouts.getMainOutputChannelSet() == juce::AudioChannelSet::stereo()
        && layouts.getMainInputChannelSet().isDisabled();
}

//==============================================================================
int AbliteratorProcessor::inputFramesFor (int numOutputFrames) noexcept
{
    // The same loop as juce::GenericInterpolator::interpolateImpl, without the output.
    auto pos = interpolatorPhase;
    int needed = 0;

    for (int i = 0; i < numOutputFrames; ++i)
    {
        while (pos >= 1.0)
        {
            ++needed;
            pos -= 1.0;
        }

        pos += speedRatio;
    }

    interpolatorPhase = pos;
    return needed;
}

void AbliteratorProcessor::shapeStaging (int got, int needed) noexcept
{
    // Frames the ring supplied play as they are, after a fade in if a shortfall came before
    // them. Frames it could not supply continue from the last frame played, fading to silence
    // over kFadeFrames.
    constexpr float step = 1.0f / (float) kFadeFrames;
    auto* l = stagingL.data();
    auto* r = stagingR.data();

    if (got > 0)
    {
        if (fadeInGain < 1.0f)
        {
            for (int j = 0; j < got; ++j)
            {
                l[j] *= fadeInGain;
                r[j] *= fadeInGain;
                fadeInGain = std::min (1.0f, fadeInGain + step);
            }
        }

        heldL = l[got - 1];
        heldR = r[got - 1];
        starvedFrames = 0;
    }

    for (int j = got; j < needed; ++j)
    {
        if (starvedFrames < kFadeFrames)
        {
            ++starvedFrames;
            const auto gain = 1.0f - (float) starvedFrames * step;
            l[j] = heldL * gain;
            r[j] = heldR * gain;
        }
        else
        {
            l[j] = 0.0f;
            r[j] = 0.0f;
        }

        fadeInGain = 0.0f;
    }
}

void AbliteratorProcessor::renderChunk (Ring::AudioBlock& block, float* outL, float* outR,
                                        int numFrames, bool& starved) noexcept
{
    const auto capacity = (int) stagingL.size();
    auto needed = resampling ? inputFramesFor (numFrames) : numFrames;
    jassert (needed <= capacity);
    needed = std::min (needed, capacity);

    const auto got = block.read (stagingL.data(), stagingR.data(), needed);

    if (got < needed)
        starved = true;

    shapeStaging (got, needed);

    if (resampling)
    {
        // The six-argument process() reads at most `needed` input frames and feeds zeroes past
        // them, so a mismatch with inputFramesFor() cannot read beyond the staging buffers.
        [[maybe_unused]] const auto usedL = interpolatorL.process (speedRatio, stagingL.data(), outL, numFrames, needed, 0);
        [[maybe_unused]] const auto usedR = interpolatorR.process (speedRatio, stagingR.data(), outR, numFrames, needed, 0);
        jassert (usedL == needed && usedR == needed);
    }
    else
    {
        std::copy (stagingL.data(), stagingL.data() + numFrames, outL);
        std::copy (stagingR.data(), stagingR.data() + numFrames, outR);
    }
}

void AbliteratorProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi)
{
    juce::ScopedNoDenormals noDenormals;

    // MIDI is not used yet.
    midi.clear();

    const auto numFrames = buffer.getNumSamples();
    Ring::AudioBlock block (ring);

    block.raisePluginAlive();
    block.setHostRate ((std::uint32_t) juce::roundToInt (hostRate));

    // Offline rendering (freeze, export) runs faster or slower than real time, so the engine
    // cannot keep up with it. The plugin renders silence and does not start a take.
    if (isNonRealtime() || buffer.getNumChannels() < 2 || stagingL.empty())
    {
        block.setHostPlaying (false);
        buffer.clear();
        return;
    }

    bool hostPlaying = false;

    if (auto* playHead = getPlayHead())
        if (const auto position = playHead->getPosition())
            hostPlaying = position->getIsPlaying();

    block.setHostPlaying (hostPlaying);

    auto* outL = buffer.getWritePointer (0);
    auto* outR = buffer.getWritePointer (1);
    bool starved = false;

    for (int done = 0; done < numFrames; )
    {
        const auto chunk = std::min (kChunkFrames, numFrames - done);
        renderChunk (block, outL + done, outR + done, chunk, starved);
        done += chunk;
    }

    for (int ch = 2; ch < buffer.getNumChannels(); ++ch)
        buffer.clear (ch, 0, numFrames);

    // A shortfall counts as an underrun only while the engine is alive and writing. Outside a
    // take every block is short, and counting those would say nothing.
    if (starved && ring.isEngineAlive() && block.getEngineState() == ring::enginePlaying)
        block.raiseUnderruns();
}

//==============================================================================
void AbliteratorProcessor::setZoom (double z)
{
    zoom = clampZoom (z);

    if (auto settings = openSettings())
    {
        settings->setValue ("zoom", zoom);
        settings->saveIfNeeded();
    }
}

void AbliteratorProcessor::getStateInformation (juce::MemoryBlock& dest)
{
    juce::ValueTree state ("Abliterator");
    state.setProperty ("zoom", zoom, nullptr);
    state.setProperty ("editorWidth", editorWidth, nullptr);
    state.setProperty ("editorHeight", editorHeight, nullptr);
    juce::MemoryOutputStream out (dest, false);
    state.writeToStream (out);
}

void AbliteratorProcessor::setStateInformation (const void* data, int size)
{
    const auto state = juce::ValueTree::readFromData (data, (size_t) size);

    if (state.hasType ("Abliterator"))
    {
        editorWidth = juce::jlimit (900, 4000, (int) state.getProperty ("editorWidth", editorWidth));
        editorHeight = juce::jlimit (560, 3000, (int) state.getProperty ("editorHeight", editorHeight));
        zoom = clampZoom ((double) state.getProperty ("zoom", zoom));
    }
}

//==============================================================================
juce::AudioProcessorEditor* AbliteratorProcessor::createEditor()
{
    return new AbliteratorEditor (*this);
}

} // namespace abliterator

//==============================================================================
juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new abliterator::AbliteratorProcessor();
}
