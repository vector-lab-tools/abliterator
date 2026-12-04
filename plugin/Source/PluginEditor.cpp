// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

#include "PluginEditor.h"
#include "PluginProcessor.h"

namespace abliterator
{

namespace
{
    const juce::Colour background { 0xff1b1b1d };
    const juce::Colour textColour { 0xffd8d8d8 };
    const juce::Colour dimColour  { 0xff8a8a8e };
    const juce::Colour warnColour { 0xffe0a040 };

    constexpr double kFallingBehindMs = 10.0;
    const char* const kAppUrl = "http://127.0.0.1:8775/";

    void styleLabel (juce::Label& label, float height, juce::Colour colour)
    {
        label.setFont (juce::FontOptions (height));
        label.setColour (juce::Label::textColourId, colour);
        label.setJustificationType (juce::Justification::centredLeft);
        label.setInterceptsMouseClicks (false, false);
    }
}

AbliteratorEditor::AbliteratorEditor (AbliteratorProcessor& p)
    : AudioProcessorEditor (&p), owner (p)
{
    styleLabel (title, 15.0f, textColour);
    title.setText ("Abliterator", juce::dontSendNotification);

    styleLabel (statusLine, 13.0f, textColour);
    styleLabel (detailLine, 12.0f, dimColour);
    styleLabel (warningLine, 12.0f, warnColour);

    openButton.setColour (juce::TextButton::buttonColourId, juce::Colour (0xff2c2c30));
    openButton.setColour (juce::TextButton::textColourOffId, textColour);
    openButton.onClick = [] { juce::URL (kAppUrl).launchInDefaultBrowser(); };

    addAndMakeVisible (title);
    addAndMakeVisible (statusLine);
    addAndMakeVisible (detailLine);
    addAndMakeVisible (warningLine);
    addAndMakeVisible (openButton);

    setSize (420, 160);
    timerCallback();
    startTimerHz (10);
}

AbliteratorEditor::~AbliteratorEditor()
{
    stopTimer();
}

void AbliteratorEditor::paint (juce::Graphics& g)
{
    g.fillAll (background);
}

void AbliteratorEditor::resized()
{
    auto area = getLocalBounds().reduced (14, 10);

    title.setBounds (area.removeFromTop (22));
    area.removeFromTop (4);
    statusLine.setBounds (area.removeFromTop (20));
    detailLine.setBounds (area.removeFromTop (18));
    warningLine.setBounds (area.removeFromTop (18));

    openButton.setBounds (area.removeFromBottom (26).removeFromLeft (140));
}

void AbliteratorEditor::timerCallback()
{
    const auto s = owner.getRing().getStatus();

    const bool running = s.mapped && s.engineAlive && s.engineState != ring::engineNotRunning;
    const bool playing = running && s.engineState == ring::enginePlaying;

    statusLine.setText (! running ? "Engine not running"
                                  : (playing ? "Engine playing" : "Engine ready"),
                        juce::dontSendNotification);

    const auto fillFrames = s.writePos >= s.readPos ? s.writePos - s.readPos : 0;
    const auto fillMs = (double) fillFrames * 1000.0 / (double) ring::kSampleRate;

    juce::String detail;

    if (s.mapped)
        detail << "Fill " << juce::String (fillMs, 1) << " ms"
               << "   Underruns " << (int) s.underruns
               << "   Host " << (s.hostRate > 0 ? juce::String ((int) s.hostRate) + " Hz" : juce::String ("-"));
    else
        detail << "No ring file";

    detailLine.setText (detail, juce::dontSendNotification);

    warningLine.setText (playing && fillMs < kFallingBehindMs ? "The engine is falling behind" : "",
                         juce::dontSendNotification);
}

} // namespace abliterator
