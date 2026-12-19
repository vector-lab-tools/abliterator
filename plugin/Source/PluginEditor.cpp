// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

#include "PluginEditor.h"
#include "PluginProcessor.h"
#include "WebZoom.h"

namespace abliterator
{

namespace
{
    const juce::Colour background { 0xff1b1b1d };
    const juce::Colour stripColour { 0xff232326 };
    const juce::Colour textColour { 0xffd8d8d8 };
    const juce::Colour dimColour  { 0xff8a8a8e };
    const juce::Colour warnColour { 0xffe0a040 };

    constexpr double kFallingBehindMs = 10.0;
    constexpr int kStripHeight = 26;
    constexpr int kRetryTicks = 20;              // a failed load is tried again after 2 s (the timer runs at 10 Hz)

    const char* const kPageUrl = "http://127.0.0.1:8775/?plugin=1";
    const char* const kPageOrigin = "http://127.0.0.1:8775/";
    const char* const kAppPath = "/Applications/Abliterator.app";

    void styleLabel (juce::Label& label, float height, juce::Colour colour)
    {
        label.setFont (juce::FontOptions (height));
        label.setColour (juce::Label::textColourId, colour);
        label.setJustificationType (juce::Justification::centredLeft);
        label.setInterceptsMouseClicks (false, false);
    }

    void styleButton (juce::TextButton& b)
    {
        b.setColour (juce::TextButton::buttonColourId, juce::Colour (0xff2c2c30));
        b.setColour (juce::TextButton::textColourOffId, textColour);
    }

    // The installed app if there is one, else the page in the default browser (a setup run from source).
    void openApp()
    {
        const juce::File app (kAppPath);

        if (app.exists())
            app.startAsProcess();
        else
            juce::URL ("http://127.0.0.1:8775/").launchInDefaultBrowser();
    }
}

AbliteratorEditor::Page::Page (const Options& options)
    : juce::WebBrowserComponent (options)
{
}

bool AbliteratorEditor::Page::pageAboutToLoad (const juce::String& url)
{
    // Native integration is on, so only the Abliterator page may load here.
    if (url.startsWith (kPageOrigin) || url.startsWith ("about:"))
        return true;

    juce::URL (url).launchInDefaultBrowser();
    return false;
}

bool AbliteratorEditor::Page::pageLoadHadNetworkError (const juce::String&)
{
    failed = true;
    return false;      // no error page: the editor shows its own message and tries again
}

AbliteratorEditor::AbliteratorEditor (AbliteratorProcessor& p)
    : AudioProcessorEditor (&p), owner (p)
{
    styleLabel (statusLine, 12.0f, textColour);
    styleLabel (detailLine, 11.0f, dimColour);
    styleLabel (warningLine, 11.0f, warnColour);
    styleLabel (messageLine, 14.0f, textColour);
    messageLine.setJustificationType (juce::Justification::centred);

    styleButton (reloadButton);
    styleButton (zoomOutButton);
    styleButton (zoomInButton);
    styleLabel (zoomLabel, 11.0f, dimColour);
    zoomLabel.setJustificationType (juce::Justification::centred);
    zoomOutButton.setTooltip ("Smaller");
    zoomInButton.setTooltip ("Larger");
    zoomOutButton.onClick = [this] { stepZoom (-1); };
    zoomInButton.onClick = [this] { stepZoom (1); };
    styleButton (openButton);
    reloadButton.onClick = [this] { loadPage(); };
    openButton.onClick = [] { openApp(); };

    addAndMakeVisible (statusLine);
    addAndMakeVisible (detailLine);
    addAndMakeVisible (warningLine);
    addAndMakeVisible (reloadButton);
    addAndMakeVisible (zoomOutButton);
    addAndMakeVisible (zoomLabel);
    addAndMakeVisible (zoomInButton);
    addChildComponent (messageLine);
    addChildComponent (openButton);

    // The page's zoom buttons send abliteratorZoom ({ step: -1 or 1 }); the editor sends the page
    // its readings as abliteratorStatus (see sendStatus).
    page = std::make_unique<Page> (juce::WebBrowserComponent::Options{}
                                       .withKeepPageLoadedWhenBrowserIsHidden()
                                       .withNativeIntegrationEnabled()
                                       .withEventListener ("abliteratorZoom", [this] (const juce::var& v)
                                       {
                                           stepZoom ((int) v.getProperty ("step", 0) < 0 ? -1 : 1);
                                       }));
    addChildComponent (*page);

    setResizable (true, true);
    setResizeLimits (900, 560, 4000, 3000);
    setSize (owner.editorWidth, owner.editorHeight);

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

    if (! pageShown)
    {
        g.setColour (stripColour);
        g.fillRect (getLocalBounds().removeFromTop (kStripHeight));
    }
}

void AbliteratorEditor::resized()
{
    owner.editorWidth = getWidth();
    owner.editorHeight = getHeight();

    // The page has the readings in its own top bar, so the strip is drawn only while it is hidden.
    if (page != nullptr && pageShown)
    {
        page->setBounds (getLocalBounds());
        return;
    }

    auto area = getLocalBounds();
    auto strip = area.removeFromTop (kStripHeight).reduced (10, 3);

    reloadButton.setBounds (strip.removeFromRight (64));
    strip.removeFromRight (12);
    zoomInButton.setBounds (strip.removeFromRight (24));
    zoomLabel.setBounds (strip.removeFromRight (44));
    zoomOutButton.setBounds (strip.removeFromRight (24));
    strip.removeFromRight (8);
    statusLine.setBounds (strip.removeFromLeft (130));
    detailLine.setBounds (strip.removeFromLeft (300));
    warningLine.setBounds (strip);

    if (page != nullptr)
        page->setBounds (area);

    auto middle = area.withSizeKeepingCentre (std::min (area.getWidth(), 520), 80);
    messageLine.setBounds (middle.removeFromTop (36));
    middle.removeFromTop (10);
    openButton.setBounds (middle.removeFromTop (28).withSizeKeepingCentre (150, 28));
}

void AbliteratorEditor::loadPage()
{
    page->failed = false;
    retryTicks = 0;
    page->goToURL (kPageUrl);
}

void AbliteratorEditor::stepZoom (int direction)
{
    owner.setZoom (owner.zoom + direction * AbliteratorProcessor::kZoomStep);
    timerCallback();
}

void AbliteratorEditor::showPage (bool show)
{
    pageShown = show;
    page->setVisible (show);
    messageLine.setVisible (! show);
    openButton.setVisible (! show);

    for (auto* c : std::initializer_list<juce::Component*> { &statusLine, &detailLine, &warningLine, &reloadButton,
                                                             &zoomOutButton, &zoomLabel, &zoomInButton })
        c->setVisible (! show);

    resized();
    repaint();
}

void AbliteratorEditor::sendStatus (bool running, bool playing, double fillMs, std::uint32_t underruns, std::uint32_t hostRate)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("state", ! running ? "not running" : (playing ? "playing" : "ready"));
    o->setProperty ("fillMs", fillMs);
    o->setProperty ("underruns", (int) underruns);
    o->setProperty ("hostRate", (int) hostRate);
    o->setProperty ("behind", playing && fillMs < kFallingBehindMs);
    o->setProperty ("zoom", owner.zoom);
    o->setProperty ("zoomMin", AbliteratorProcessor::kZoomMin);
    o->setProperty ("zoomMax", AbliteratorProcessor::kZoomMax);
    page->emitEventIfBrowserIsVisible ("abliteratorStatus", juce::var (o));
}

void AbliteratorEditor::timerCallback()
{
    const auto s = owner.getRing().getStatus();

    const bool running = s.mapped && s.engineAlive && s.engineState != ring::engineNotRunning;
    const bool playing = running && s.engineState == ring::enginePlaying;

    // The page is loaded when the engine comes up (its server is up by then), and again two
    // seconds after a failed load while the engine runs.
    if (running && ! wasRunning)
        loadPage();
    else if (running && page->failed && ++retryTicks >= kRetryTicks)
        loadPage();

    wasRunning = running;

    const bool show = running && ! page->failed;

    if (show != pageShown || messageLine.isVisible() == show)
        showPage (show);

    messageLine.setText (! running ? "Abliterator is not running. Open it, and its page appears here."
                                   : "Waiting for the Abliterator page...",
                         juce::dontSendNotification);
    openButton.setVisible (! show && ! running);

    // The zoom is set on the web view once it is on screen, and again whenever it changes.
    if (pageShown && std::abs (appliedZoom - owner.zoom) > 0.001 && setWebViewZoom (*this, owner.zoom))
        appliedZoom = owner.zoom;

    zoomLabel.setText (juce::String (juce::roundToInt (owner.zoom * 100.0)) + "%", juce::dontSendNotification);
    zoomOutButton.setEnabled (owner.zoom > AbliteratorProcessor::kZoomMin + 0.001);
    zoomInButton.setEnabled (owner.zoom < AbliteratorProcessor::kZoomMax - 0.001);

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

    if (pageShown)
        sendStatus (running, playing, fillMs, s.underruns, s.hostRate);
}

} // namespace abliterator
