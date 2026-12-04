// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// The plugin's window: the Abliterator page in plugin mode (http://127.0.0.1:8775/?plugin=1) in a
// web view, under a strip that shows the engine's state, the ring fill and the underruns, with
// the page's zoom (− and +) and Reload. While the engine is not running the web view is hidden and
// the window says so, with a button that opens the Abliterator app. The window can be resized;
// its size and zoom are kept with the plugin's state, and the last zoom chosen is where new
// instances start.

#pragma once

#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_gui_extra/juce_gui_extra.h>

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
    // The web view, told when a load fails so the editor can show its own message and try again.
    struct Page : juce::WebBrowserComponent
    {
        Page();
        bool pageLoadHadNetworkError (const juce::String&) override;
        bool failed = false;
    };

    void timerCallback() override;
    void loadPage();
    void showPage (bool show);
    void stepZoom (int direction);

    AbliteratorProcessor& owner;

    juce::Label statusLine;
    juce::Label detailLine;
    juce::Label warningLine;
    juce::TextButton reloadButton { "Reload" };
    juce::TextButton zoomOutButton { juce::String::fromUTF8 ("\xe2\x88\x92") };   // minus sign
    juce::TextButton zoomInButton { "+" };
    juce::Label zoomLabel;

    juce::Label messageLine;
    juce::TextButton openButton { "Open Abliterator" };

    std::unique_ptr<Page> page;
    bool pageShown = false;
    bool wasRunning = false;
    int retryTicks = 0;
    double appliedZoom = -1.0;      // the zoom the web view has; -1 until it has been set

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (AbliteratorEditor)
};

} // namespace abliterator
