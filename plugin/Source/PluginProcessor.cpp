// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

#include "PluginProcessor.h"
#include "PluginEditor.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <iterator>
#include <thread>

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

    // The parameters, in slot order (RING.md, Parameters). Ranges and defaults are in the
    // engine's units. The string ids are stable: the plugin's state saves values against them.
    //
    // The plugin is built with JUCE_FORCE_USE_LEGACY_PARAM_IDS=1 (CMakeLists.txt), so the AU
    // and VST3 parameter ids that hosts save automation against are the parameters' indices,
    // 0 to 8 in the order they are added here, and hosts list them in that order. Entries must
    // never be reordered, removed or inserted before others from now on; a new parameter is
    // added at the end.
    struct ParamSpec
    {
        const char* id;
        const char* name;
        float min, max, def;
        int decimals;   // decimals shown; -1 shows the value as a percentage
    };

    constexpr ParamSpec kParamSpecs[] =
    {
        { "macro1",      "Macro 1",      0.0f, 1.0f, 0.0f, -1 },
        { "macro2",      "Macro 2",      0.0f, 1.0f, 0.0f, -1 },
        { "macro3",      "Macro 3",      0.0f, 1.0f, 0.0f, -1 },
        { "macro4",      "Macro 4",      0.0f, 1.0f, 0.0f, -1 },
        { "steer_x",     "Steer X",     -0.4f, 0.4f, 0.0f,  2 },
        { "steer_y",     "Steer Y",     -0.4f, 0.4f, 0.0f,  2 },
        { "strength",    "Strength",     0.0f, 8.0f, 3.0f,  1 },
        { "temperature", "Temperature",  0.5f, 2.0f, 1.3f,  2 },
        { "volume",      "Volume",       0.0f, 1.0f, 0.5f,  2 },
    };

    static_assert (std::size (kParamSpecs) == (std::size_t) ring::kNumParams, "one spec per used slot");

    juce::AudioParameterFloatAttributes attributesFor (const ParamSpec& spec)
    {
        if (spec.decimals < 0)
        {
            // Macros: 0 to 100 %. Typed text is read as a percentage, with or without the sign.
            return juce::AudioParameterFloatAttributes()
                .withStringFromValueFunction ([] (float v, int maxLength)
                {
                    auto text = juce::String (juce::roundToInt (v * 100.0f)) + "%";
                    return maxLength > 0 ? text.substring (0, maxLength) : text;
                })
                .withValueFromStringFunction ([] (const juce::String& text)
                {
                    return text.trim().trimCharactersAtEnd ("%").trim().getFloatValue() / 100.0f;
                });
        }

        const int decimals = spec.decimals;

        return juce::AudioParameterFloatAttributes()
            .withStringFromValueFunction ([decimals] (float v, int maxLength)
            {
                // A value that rounds to zero is shown as 0, not -0.
                if (std::abs (v) < 0.5f * std::pow (10.0f, (float) -decimals))
                    v = 0.0f;

                auto text = juce::String (v, decimals);
                return maxLength > 0 ? text.substring (0, maxLength) : text;
            });
    }

    const juce::Identifier kParametersTag { "Parameters" };

    // Two values closer than this fraction of the parameter's range count as the same. A host's
    // round trip of a value through its own scaling can move it by a float step, and that is
    // not a change to send to the engine or to notify the host of.
    constexpr float kSameValueFraction = 1.0e-6f;

    bool sameValue (int slot, float a, float b) noexcept
    {
        const auto& spec = kParamSpecs[slot];
        return std::abs (a - b) <= kSameValueFraction * (spec.max - spec.min);
    }

    // The host has stopped calling the plugin when no block has started for this long. Long
    // enough that a host's irregular calls during a render are not taken for a stop.
    constexpr juce::uint32 kHostStoppedMs = 1000;

    // Offline render: the longest wait for the engine's frames in one block, the pause between
    // polls, and the window in which the engine's alive counter must have changed (RING.md).
    constexpr juce::uint32 kOfflineWaitMs = 2000;
    constexpr auto kOfflinePoll = std::chrono::milliseconds (1);
    constexpr juce::uint32 kEngineAliveWindowMs = 500;

    // MIDI controllers the plugin reads (RING.md, MIDI); the others are ignored.
    constexpr int kCcSustain = 64;
    constexpr int kCcAllSoundOff = 120;
    constexpr int kCcResetAllControllers = 121;
    constexpr int kCcAllNotesOff = 123;
}

AbliteratorProcessor::AbliteratorProcessor()
    : AudioProcessor (BusesProperties().withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
    if (auto settings = openSettings())
        zoom = clampZoom (settings->getDoubleValue ("zoom", 1.0));   // the last zoom chosen; a saved set's own zoom replaces it

    // Added in slot order, so a parameter's index is its slot.
    for (int slot = 0; slot < ring::kNumParams; ++slot)
    {
        const auto& spec = kParamSpecs[slot];
        auto param = std::make_unique<juce::AudioParameterFloat> (juce::ParameterID { spec.id, 1 }, spec.name,
                                                                  juce::NormalisableRange<float> (spec.min, spec.max),
                                                                  spec.def, attributesFor (spec));
        params[(size_t) slot] = param.get();
        addParameter (param.release());
        jassert (params[(size_t) slot]->getParameterIndex() == slot);

        slotBusy[(size_t) slot].store (false, std::memory_order_relaxed);
        lastSent[(size_t) slot] = params[(size_t) slot]->get();
        params[(size_t) slot]->addListener (this);
    }

    watchedChangeMs = juce::Time::getMillisecondCounter();
    startTimerHz (30);

    // Latency stays at the default of zero. The engine is a live source with no timeline the
    // host could line up, so there is nothing for delay compensation to move earlier: the ring
    // lead (about 80 ms) and the resampler's delay (about 2 ms) are part of playing live, as
    // with a hardware synth on an audio input. Reporting them would only delay every other
    // track by the same amount.
}

AbliteratorProcessor::~AbliteratorProcessor()
{
    stopTimer();

    for (auto* p : params)
        p->removeListener (this);

    // The host has stopped processing before it destroys the plugin. A take started by notes
    // this instance held must not keep playing.
    releaseNotesNow();
}

//==============================================================================
// Parameters between the host and the engine.
//
// Which side wins when a set is opened (or the engine starts, or the ring file is made again):
// host writes stay closed until the engine is seen alive. At that moment, slot by slot,
//   1. a parameter the host has moved since the set was loaded (automation or a modulator
//      already running, or a knob turned while the engine was away) keeps the host's value,
//      which is written to the engine;
//   2. otherwise, if the engine has published the slot (engine_seq is not zero), the parameter
//      takes the engine's value, notifying the host only if the value differs;
//   3. otherwise (the engine has not published the slot) the parameter keeps its value and
//      nothing is written until the host moves it.
// After that the latest change wins: a host change is written to the engine at once, and an
// engine change sets the parameter at the next 30 Hz tick. The values restored from a saved
// set while host writes are closed count as the starting point, not as a host move, so they
// are never pushed over the engine's state.

void AbliteratorProcessor::lockSlot (int slot) noexcept
{
    // Never on the audio thread: the message thread, or the thread a host restores state on.
    // The other holders (the audio thread, a host thread) hold a slot for a few atomic
    // operations and never wait, so this spins briefly at most.
    while (slotBusy[(size_t) slot].exchange (true, std::memory_order_acquire))
        std::this_thread::yield();
}

void AbliteratorProcessor::unlockSlot (int slot) noexcept
{
    slotBusy[(size_t) slot].store (false, std::memory_order_release);
}

void AbliteratorProcessor::pushSlot (int slot) noexcept
{
    // Any thread, including the audio thread: lock-free and allocation-free. If another thread
    // holds the slot (the message thread applying the engine's value, whose own listener
    // callback lands here, or a second writer), this call writes nothing. The check at the
    // start of the next audio block writes any difference left over.
    if (! ring.hostWritesAreOpen())
        return;

    auto& busy = slotBusy[(size_t) slot];

    if (busy.exchange (true, std::memory_order_acquire))
        return;

    const auto value = params[(size_t) slot]->get();

    if (! sameValue (slot, value, lastSent[(size_t) slot]) && ring.writeHostValue (slot, value))
        lastSent[(size_t) slot] = value;

    busy.store (false, std::memory_order_release);
}

void AbliteratorProcessor::parameterValueChanged (int parameterIndex, float)
{
    if (parameterIndex >= 0 && parameterIndex < ring::kNumParams)
        pushSlot (parameterIndex);
}

void AbliteratorProcessor::applyEngineValue (int slot, float engineValue)
{
    // Message thread, with the slot held, so the listener callback that setValueNotifyingHost
    // makes finds the slot busy and writes nothing back (no echo). lastSent is set to the value
    // the parameter will hold, so the audio thread's per-block check sees no difference either.
    if (! std::isfinite (engineValue))
        return;

    auto& p = *params[(size_t) slot];
    const auto normalised = p.convertTo0to1 (engineValue);   // clamps to the range
    const auto value = p.convertFrom0to1 (normalised);

    lastSent[(size_t) slot] = value;

    if (sameValue (slot, p.get(), value))
        return;

    p.beginChangeGesture();
    p.setValueNotifyingHost (normalised);
    p.endChangeGesture();
}

void AbliteratorProcessor::syncWithEngine()
{
    // Called with host writes closed and the engine alive. See the rule above.
    std::array<bool, ring::kNumParams> movedByHost {};

    for (int slot = 0; slot < ring::kNumParams; ++slot)
    {
        std::uint32_t seq = 0;
        float value = 0.0f;

        if (! ring.readEngineValue (slot, seq, value))
            return;

        lastEngineSeq[(size_t) slot] = seq;

        lockSlot (slot);
        movedByHost[(size_t) slot] = ! sameValue (slot, params[(size_t) slot]->get(), lastSent[(size_t) slot]);

        if (! movedByHost[(size_t) slot] && seq != 0)
            applyEngineValue (slot, value);

        unlockSlot (slot);
    }

    ring.openHostWrites();

    for (int slot = 0; slot < ring::kNumParams; ++slot)
        if (movedByHost[(size_t) slot])
            pushSlot (slot);
}

void AbliteratorProcessor::timerCallback()
{
    watchForHostStop();

    // The ring closes host writes while the engine is not alive and on a new or remade file.
    if (! ring.isEngineAlive())
        return;

    if (! ring.hostWritesAreOpen())
    {
        syncWithEngine();
        return;
    }

    // One notification per changed slot, with the slot's latest value.
    for (int slot = 0; slot < ring::kNumParams; ++slot)
    {
        std::uint32_t seq = 0;
        float value = 0.0f;

        if (! ring.readEngineValue (slot, seq, value))
            return;

        if (seq == lastEngineSeq[(size_t) slot])
            continue;

        lastEngineSeq[(size_t) slot] = seq;
        lockSlot (slot);
        applyEngineValue (slot, value);
        unlockSlot (slot);
    }
}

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

    gateAttackStep = (float) (1000.0 / (kGateAttackMs * hostRate));
    gateReleaseStep = (float) (1000.0 / (kGateReleaseMs * hostRate));
    gateLevel = 0.0f;

    wasOffline = false;
    offlineGaveUp = false;
}

void AbliteratorProcessor::releaseResources()
{
    // The audio thread is stopped here, so this thread may take the ring's audio access.
    {
        Ring::AudioBlock block (ring);
        block.setHostPlaying (false);
    }

    releaseNotesNow();
    wasOffline = false;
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

int AbliteratorProcessor::inputFramesForChunk (int numOutputFrames) noexcept
{
    const auto needed = resampling ? inputFramesFor (numOutputFrames) : numOutputFrames;
    jassert (needed <= (int) stagingL.size());
    return std::min (needed, (int) stagingL.size());
}

int AbliteratorProcessor::renderChunk (Ring::AudioBlock& block, float* outL, float* outR,
                                       int numFrames, int needed, bool& starved) noexcept
{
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

    return got;
}

//==============================================================================
// MIDI: the held notes.
//
// A note-on adds the note at the end of the list (a note already held moves to the end with
// its new velocity). A note-off, or a note-on with velocity 0, removes it, unless the sustain
// pedal (CC 64 at 64 or above) is down, in which case the note stays held until the pedal
// lifts. CC 123 (All Notes Off) and CC 120 (All Sound Off) release every note, sustained ones
// included; the pedal's own state is kept. CC 121 (Reset All Controllers) lifts the pedal, as
// it resets the sustain controller. With 32 notes held a new note replaces the oldest note
// held only by the pedal, or failing that the oldest note. Notes on all channels are merged.

void AbliteratorProcessor::removeHeld (int index) noexcept
{
    for (int i = index + 1; i < heldCount; ++i)
        held[(size_t) (i - 1)] = held[(size_t) i];

    --heldCount;
}

void AbliteratorProcessor::pressNote (std::uint8_t note, std::uint8_t velocity) noexcept
{
    for (int i = 0; i < heldCount; ++i)
    {
        if (held[(size_t) i].note == note)
        {
            removeHeld (i);
            break;
        }
    }

    if (heldCount == ring::kMaxNotes)
    {
        int victim = 0;

        for (int i = 0; i < heldCount; ++i)
        {
            if (held[(size_t) i].sustained)
            {
                victim = i;
                break;
            }
        }

        removeHeld (victim);
    }

    held[(size_t) heldCount++] = HeldNote { note, velocity, false };
}

void AbliteratorProcessor::releaseNote (std::uint8_t note) noexcept
{
    for (int i = 0; i < heldCount; ++i)
    {
        if (held[(size_t) i].note != note)
            continue;

        if (pedalDown)
            held[(size_t) i].sustained = true;
        else
            removeHeld (i);

        return;
    }
}

void AbliteratorProcessor::setPedal (bool down) noexcept
{
    pedalDown = down;

    if (down)
        return;

    for (int i = heldCount - 1; i >= 0; --i)
        if (held[(size_t) i].sustained)
            removeHeld (i);
}

int AbliteratorProcessor::handleMidi (const juce::MidiBuffer& midi) noexcept
{
    // The raw bytes are read in place: building a juce::MidiMessage could allocate for a long
    // message (SysEx), which the audio thread must not do.
    int program = -1;
    numGateEvents = 0;
    bool open = heldCount > 0;

    for (const auto metadata : midi)
    {
        const auto* data = metadata.data;

        if (data == nullptr || metadata.numBytes < 2)
            continue;

        const auto type = data[0] & 0xF0;
        const auto first = (std::uint8_t) (data[1] & 0x7F);
        const auto second = metadata.numBytes >= 3 ? (std::uint8_t) (data[2] & 0x7F) : (std::uint8_t) 0;

        switch (type)
        {
            case 0x90:
                if (metadata.numBytes < 3)
                    break;

                if (second > 0)
                    pressNote (first, second);
                else
                    releaseNote (first);

                break;

            case 0x80:
                if (metadata.numBytes >= 3)
                    releaseNote (first);

                break;

            case 0xB0:
                if (metadata.numBytes < 3)
                    break;

                if (first == kCcSustain)
                    setPedal (second >= 64);
                else if (first == kCcAllNotesOff || first == kCcAllSoundOff)
                    heldCount = 0;
                else if (first == kCcResetAllControllers)
                    setPedal (false);

                break;

            case 0xC0:
                program = first;
                break;

            default:
                break;   // pitch bend, pressure, system messages: not used
        }

        if ((heldCount > 0) != open)
        {
            open = heldCount > 0;

            // A block with more changes than this keeps its last: the gate ends the block as
            // the notes do.
            const auto slot = std::min (numGateEvents, kMaxGateEvents - 1);
            gateEvents[(size_t) slot] = GateEvent { metadata.samplePosition, open };
            numGateEvents = slot + 1;
        }
    }

    return program;
}

void AbliteratorProcessor::syncNoteBlock (Ring::AudioBlock& block) noexcept
{
    // With noteWriterBusy held. Writes the note block when the held notes differ from what was
    // last written, or when the file has been made again (note_seq back at zero) while notes
    // are held.
    if (! block.isValid())
        return;

    bool differs = heldCount != writtenCount;

    for (int i = 0; i < heldCount && ! differs; ++i)
        differs = held[(size_t) i].note != writtenNotes[(size_t) i]
               || held[(size_t) i].velocity != writtenVelocities[(size_t) i];

    if (writtenSeq != 0 && block.getNoteSeq() == 0)
    {
        // A new file holds no notes. Nothing needs writing unless notes are held.
        writtenSeq = 0;
        writtenCount = 0;
        differs = heldCount > 0;
    }

    if (! differs)
        return;

    for (int i = 0; i < heldCount; ++i)
    {
        writtenNotes[(size_t) i] = held[(size_t) i].note;
        writtenVelocities[(size_t) i] = held[(size_t) i].velocity;
    }

    writtenCount = heldCount;
    writtenSeq = block.writeNotes (writtenNotes.data(), writtenVelocities.data(), writtenCount);

    // A change of notes may start or stop a take, so an offline wait that ran out may succeed.
    offlineGaveUp = false;
}

void AbliteratorProcessor::releaseWrittenNotes (Ring::AudioBlock& block) noexcept
{
    // With noteWriterBusy held.
    if (writtenCount == 0 || ! block.isValid())
        return;

    writtenCount = 0;
    writtenSeq = block.writeNotes (writtenNotes.data(), writtenVelocities.data(), 0);
}

void AbliteratorProcessor::releaseNotesNow()
{
    // Not the audio thread: releaseResources and the destructor, when the host is not
    // processing. The message thread's stop check may hold the writer for a moment.
    while (noteWriterBusy.exchange (true, std::memory_order_acquire))
        std::this_thread::yield();

    heldCount = 0;
    pedalDown = false;
    releasedWhileStopped.store (false, std::memory_order_relaxed);

    {
        Ring::AudioBlock block (ring);
        releaseWrittenNotes (block);

        if (offlineWritten.exchange (false, std::memory_order_relaxed))
            block.setOffline (false);
    }

    noteWriterBusy.store (false, std::memory_order_release);
}

void AbliteratorProcessor::watchForHostStop()
{
    // Message thread. When no block has started for kHostStoppedMs, and none is running, the
    // written notes are released and offline is cleared, so a take does not hang on notes the
    // host will not release. The audio thread clears its held notes when it next runs.
    const auto now = juce::Time::getMillisecondCounter();
    const auto blocks = blockCounter.load (std::memory_order_acquire);

    if (blocks != watchedBlockCounter)
    {
        watchedBlockCounter = blocks;
        watchedChangeMs = now;
        stopHandled = false;
        return;
    }

    if (stopHandled || inBlock.load (std::memory_order_acquire) || now - watchedChangeMs < kHostStoppedMs)
        return;

    // If the audio thread holds the writer it is running; look again at the next tick.
    if (noteWriterBusy.exchange (true, std::memory_order_acquire))
        return;

    {
        Ring::AudioBlock block (ring);
        releaseWrittenNotes (block);

        if (offlineWritten.exchange (false, std::memory_order_relaxed))
            block.setOffline (false);
    }

    releasedWhileStopped.store (true, std::memory_order_release);
    noteWriterBusy.store (false, std::memory_order_release);
    stopHandled = true;
}

//==============================================================================
bool AbliteratorProcessor::readHostPlaying() noexcept
{
    if (auto* playHead = getPlayHead())
        if (const auto position = playHead->getPosition())
            return position->getIsPlaying();

    return false;
}

void AbliteratorProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi)
{
    juce::ScopedNoDenormals noDenormals;

    inBlock.store (true, std::memory_order_seq_cst);
    blockCounter.fetch_add (1, std::memory_order_seq_cst);

    struct LeaveBlock
    {
        std::atomic<bool>& flag;
        ~LeaveBlock() { flag.store (false, std::memory_order_release); }
    } leaveBlock { inBlock };

    // Some hosts deliver automation without a listener callback, so every parameter is
    // compared with the value last sent at the start of each block.
    for (int slot = 0; slot < ring::kNumParams; ++slot)
        pushSlot (slot);

    // Notes released while the host was not calling are gone; the host's later note-offs for
    // them find nothing.
    if (releasedWhileStopped.exchange (false, std::memory_order_acquire))
    {
        heldCount = 0;
        pedalDown = false;
    }

    const bool gateOpenAtStart = heldCount > 0;
    const auto program = handleMidi (midi);
    midi.clear();

    const auto numFrames = buffer.getNumSamples();
    const bool offline = isNonRealtime();
    const bool canRender = buffer.getNumChannels() >= 2 && ! stagingL.empty();
    bool starved = false;

    {
        Ring::AudioBlock block (ring);

        block.raisePluginAlive();
        block.setHostRate ((std::uint32_t) juce::roundToInt (hostRate));
        block.setOffline (offline);
        offlineWritten.store (offline && block.isValid(), std::memory_order_relaxed);

        // Notes start the take; the transport's stop ends one the notes started.
        block.setHostPlaying (readHostPlaying());

        // The writer is only tried: if the message thread holds it, the notes go next block.
        if (! noteWriterBusy.exchange (true, std::memory_order_acquire))
        {
            syncNoteBlock (block);
            noteWriterBusy.store (false, std::memory_order_release);
        }

        if (program >= 0)
            block.writeProgram (program);

        if (! offline)
        {
            wasOffline = false;

            if (! canRender)
            {
                buffer.clear();
                return;
            }

            auto* outL = buffer.getWritePointer (0);
            auto* outR = buffer.getWritePointer (1);

            for (int done = 0; done < numFrames; )
            {
                const auto chunk = std::min (kChunkFrames, numFrames - done);
                renderChunk (block, outL + done, outR + done, chunk, inputFramesForChunk (chunk), starved);
                done += chunk;
            }

            // A shortfall counts as an underrun only while the engine is alive and writing.
            // Outside a take every block is short, and counting those would say nothing.
            if (starved && ring.isEngineAlive() && block.getEngineState() == ring::enginePlaying)
                block.raiseUnderruns();
        }
    }

    if (offline)
    {
        if (! canRender)
        {
            buffer.clear();
            return;
        }

        renderOffline (buffer.getWritePointer (0), buffer.getWritePointer (1), numFrames);
    }

    applyGate (buffer.getWritePointer (0), buffer.getWritePointer (1), numFrames, gateOpenAtStart);

    for (int ch = 2; ch < buffer.getNumChannels(); ++ch)
        buffer.clear (ch, 0, numFrames);
}

void AbliteratorProcessor::applyGate (float* outL, float* outR, int numFrames, bool openAtStart) noexcept
{
    bool open = openAtStart;
    int next = 0;

    for (int i = 0; i < numFrames; ++i)
    {
        while (next < numGateEvents && gateEvents[(size_t) next].sample <= i)
            open = gateEvents[(size_t) next++].open;

        gateLevel = open ? std::min (1.0f, gateLevel + gateAttackStep)
                         : std::max (0.0f, gateLevel - gateReleaseStep);

        // smoothstep: no corner where the fade starts or ends
        const auto gain = gateLevel * gateLevel * (3.0f - 2.0f * gateLevel);
        outL[i] *= gain;
        outR[i] *= gain;
    }

    numGateEvents = 0;
}

void AbliteratorProcessor::processBlockBypassed (juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi)
{
    // The host is still calling, so the stop check stays quiet; the notes are released here.
    blockCounter.fetch_add (1, std::memory_order_seq_cst);
    releasedWhileStopped.store (false, std::memory_order_relaxed);

    heldCount = 0;
    pedalDown = false;
    gateLevel = 0.0f;
    midi.clear();

    const bool offline = isNonRealtime();

    {
        Ring::AudioBlock block (ring);
        block.setOffline (offline);
        offlineWritten.store (offline && block.isValid(), std::memory_order_relaxed);
        block.setHostPlaying (readHostPlaying());

        if (! noteWriterBusy.exchange (true, std::memory_order_acquire))
        {
            syncNoteBlock (block);
            noteWriterBusy.store (false, std::memory_order_release);
        }
    }

    wasOffline = false;
    buffer.clear();
}

//==============================================================================
// Offline render (RING.md, Offline render).
//
// The block is made a chunk at a time, as in real time. Before each chunk is read the plugin
// waits until the ring holds the chunk's frames, polling about every millisecond, for at most
// kOfflineWaitMs over the whole block. It waits only while the engine is writing or about to:
// engine_state is playing, or notes are held and the engine is ready (a take is starting).
// It stops waiting when the engine's alive counter has not changed for kEngineAliveWindowMs.
// After a wait runs out, the following blocks do not wait until a block receives frames without
// running out, the notes change or engine_state changes, so an engine that has stopped writing
// does not hold every block for 2 s. A shortfall is played as what arrived, faded to silence, and
// counts as an underrun when frames were expected (notes held or the engine playing).
// No AudioBlock is held across a sleep, so the message thread can replace the mapping.

bool AbliteratorProcessor::waitForFrames (int needed, juce::uint32 blockStartMs, bool& timedOut)
{
    for (;;)
    {
        bool valid = false;
        std::uint64_t available = 0;
        std::uint32_t state = ring::engineNotRunning;
        std::uint64_t aliveCounter = 0;

        {
            Ring::AudioBlock block (ring);
            valid = block.isValid();
            available = block.availableFrames();
            state = block.getEngineState();
            aliveCounter = block.getEngineAliveCounter();
        }

        const auto now = juce::Time::getMillisecondCounter();

        if (aliveCounter != offlineAliveValue)
        {
            offlineAliveValue = aliveCounter;
            offlineAliveChangeMs = now;
        }

        if (offlineGaveUp && state != offlineGaveUpState)
            offlineGaveUp = false;

        const bool expected = heldCount > 0 || state == ring::enginePlaying;

        if (! valid || available >= (std::uint64_t) needed)
            return expected;

        const bool engineAlive = now - offlineAliveChangeMs <= kEngineAliveWindowMs;
        const bool engineWillWrite = state == ring::enginePlaying || (heldCount > 0 && state == ring::engineReady);

        if (timedOut || offlineGaveUp || ! engineAlive || ! engineWillWrite)
            return expected;

        if (now - blockStartMs >= kOfflineWaitMs)
        {
            timedOut = true;
            offlineGaveUpState = state;
            return expected;
        }

        std::this_thread::sleep_for (kOfflinePoll);
    }
}

void AbliteratorProcessor::renderOffline (float* outL, float* outR, int numFrames)
{
    const auto blockStartMs = juce::Time::getMillisecondCounter();

    if (! wasOffline)
    {
        // A render has begun. The engine's liveness so far comes from the message thread's
        // judgement; from here on it is judged on this thread.
        wasOffline = true;
        offlineGaveUp = false;

        Ring::AudioBlock block (ring);
        offlineAliveValue = block.getEngineAliveCounter();
        offlineAliveChangeMs = ring.isEngineAlive() ? blockStartMs : blockStartMs - (kEngineAliveWindowMs + 1);
    }

    bool timedOut = false, expected = false, starved = false;
    int received = 0;

    for (int done = 0; done < numFrames; )
    {
        const auto chunk = std::min (kChunkFrames, numFrames - done);
        const auto needed = inputFramesForChunk (chunk);

        if (waitForFrames (needed, blockStartMs, timedOut))
            expected = true;

        Ring::AudioBlock block (ring);
        received += renderChunk (block, outL + done, outR + done, chunk, needed, starved);
        done += chunk;
    }

    if (timedOut)
        offlineGaveUp = true;
    else if (received > 0)
        offlineGaveUp = false;

    if (starved && expected)
    {
        Ring::AudioBlock block (ring);
        block.raiseUnderruns();
    }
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

    juce::ValueTree values (kParametersTag);

    for (int slot = 0; slot < ring::kNumParams; ++slot)
        values.setProperty (kParamSpecs[slot].id, (double) params[(size_t) slot]->get(), nullptr);

    state.appendChild (values, nullptr);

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

        // A state saved before the parameters existed has no Parameters child, and the
        // parameters keep their values.
        const auto values = state.getChildWithName (kParametersTag);

        for (int slot = 0; values.isValid() && slot < ring::kNumParams; ++slot)
        {
            const juce::Identifier id (kParamSpecs[slot].id);

            if (! values.hasProperty (id))
                continue;

            const auto saved = (float) (double) values.getProperty (id);

            if (! std::isfinite (saved))
                continue;

            auto& p = *params[(size_t) slot];
            const auto normalised = p.convertTo0to1 (saved);

            // With host writes open (the engine alive) this is a deliberate recall, and the
            // listener writes the value to the engine. With them closed (a set being opened)
            // the value is the starting point and is not pushed later (see the rule above).
            const bool open = ring.hostWritesAreOpen();

            if (! juce::exactlyEqual (p.get(), p.convertFrom0to1 (normalised)))
                p.setValueNotifyingHost (normalised);

            if (! open)
            {
                lockSlot (slot);
                lastSent[(size_t) slot] = p.get();
                unlockSlot (slot);
            }
        }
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
