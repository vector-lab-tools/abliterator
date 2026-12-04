// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// A small status panel: the engine's state, the ring fill, underruns and the host rate,
// a warning when the engine falls behind, and a button that opens the Abliterator page.

#pragma once

#include <juce_audio_processors/juce_audio_processors.h>

namespace abliterator
{

class AbliteratorProcessor;

class AbliteratorEditor : public juce::AudioProcessorEditor,
                          private juce::Timer
{
public:
    explicit AbliteratorEditor (AbliteratorProcessor&);
    ~AbliteratorEditor() override;

    void paint (juce::Graphics&) override;
    void resized() override;

private:
    void timerCallback() override;

    AbliteratorProcessor& owner;

    juce::Label title;
    juce::Label statusLine;
    juce::Label detailLine;
    juce::Label warningLine;
    juce::TextButton openButton { "Open Abliterator" };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (AbliteratorEditor)
};

} // namespace abliterator
