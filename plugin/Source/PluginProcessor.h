// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// The instrument: a stereo output with no input, on a MIDI track. Each audio block it pulls
// the engine's 48 kHz frames from the ring, converts them to the host's rate, and writes them
// out. It also raises plugin_alive, writes host_rate, writes offline, and passes the host
// transport's play state to the engine through host_playing, for information only.
//
// MIDI (RING.md, MIDI): the held notes, in the order they were pressed, go to the ring's note
// block, which starts and stops takes on the engine's side and pitches its Sources; a program
// change goes to program and program_seq. The held notes are released (note_count 0) when the
// host releases resources, bypasses the plugin, stops calling it, or destroys it.
//
// Offline renders (RING.md, Offline render): each block waits for the engine's frames, polling
// about every millisecond, up to 2 s a block. The real-time path never waits.
//
// Nine host-automatable parameters (RING.md, Parameters) pass between the host and the engine
// through the ring's parameter slots: a host change is written to host_value and host_seq, and
// an engine change, read from engine_value and engine_seq about 30 times a second on the
// message thread, sets the parameter and notifies the host.

#pragma once

#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_audio_basics/juce_audio_basics.h>

#include "Ring.h"

#include <array>
#include <atomic>
#include <cstdint>
#include <vector>

namespace abliterator
{

class AbliteratorProcessor : public juce::AudioProcessor,
                             private juce::AudioProcessorParameter::Listener,
                             private juce::Timer
{
public:
    AbliteratorProcessor();
    ~AbliteratorProcessor() override;

    void prepareToPlay (double sampleRate, int maximumExpectedSamplesPerBlock) override;
    void releaseResources() override;
    bool isBusesLayoutSupported (const BusesLayout& layouts) const override;

    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
    using AudioProcessor::processBlock;

    // While bypassed the plugin holds no notes, reads nothing and outputs silence.
    void processBlockBypassed (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
    using AudioProcessor::processBlockBypassed;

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

    // The state is the window's size and zoom and the nine parameters' values. The rest of the
    // sound's settings live in the engine and its page. A state saved before the parameters
    // existed loads with the parameters left as they are.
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
    // Parameters. Each slot's lastSent is the value the engine holds as far as the plugin knows:
    // the value last written to host_value or last taken from engine_value. It is read and
    // written only by a thread holding the slot's slotBusy flag.
    void parameterValueChanged (int parameterIndex, float newValue) override;
    void parameterGestureChanged (int, bool) override {}
    void timerCallback() override;

    void pushSlot (int slot) noexcept;
    void lockSlot (int slot) noexcept;
    void unlockSlot (int slot) noexcept;
    void applyEngineValue (int slot, float engineValue);
    void syncWithEngine();

    std::array<juce::AudioParameterFloat*, ring::kNumParams> params {};
    std::array<float, ring::kNumParams> lastSent {};
    std::array<std::atomic<bool>, ring::kNumParams> slotBusy {};
    std::array<std::uint32_t, ring::kNumParams> lastEngineSeq {};   // message thread only

    // Output frames handled per pass through the resampler. Host blocks longer than this are
    // processed in several passes, so the staging buffers have a fixed size.
    static constexpr int kChunkFrames = 512;

    // Length of the fade to silence on an underrun and of the fade back in, in 48 kHz frames (3 ms).
    static constexpr int kFadeFrames = 144;

    // Reads `needed` 48 kHz frames (or fewer) from the ring and makes numFrames output frames
    // of them. Returns the frames the ring supplied.
    int renderChunk (Ring::AudioBlock&, float* outL, float* outR, int numFrames, int needed, bool& starved) noexcept;
    void shapeStaging (int got, int needed) noexcept;
    int inputFramesFor (int numOutputFrames) noexcept;
    int inputFramesForChunk (int numOutputFrames) noexcept;

    bool readHostPlaying() noexcept;
    void renderOffline (float* outL, float* outR, int numFrames);
    bool waitForFrames (int needed, juce::uint32 blockStartMs, bool& timedOut);

    //==============================================================================
    // MIDI. The held notes, oldest press first, are owned by the audio thread (and by the
    // thread calling releaseResources or the destructor, when the host is not processing).
    struct HeldNote
    {
        std::uint8_t note = 0, velocity = 0;
        bool sustained = false;   // released by its key, held by the sustain pedal
    };

    // Reads the block's MIDI into the held notes. Returns the last program change in the
    // block, or -1.
    int handleMidi (const juce::MidiBuffer&) noexcept;
    void pressNote (std::uint8_t note, std::uint8_t velocity) noexcept;
    void releaseNote (std::uint8_t note) noexcept;
    void setPedal (bool down) noexcept;
    void removeHeld (int index) noexcept;

    std::array<HeldNote, ring::kMaxNotes> held {};
    int heldCount = 0;
    bool pedalDown = false;

    // The note gate (RING.md, MIDI). The sound plays while any note is held: the gate opens over
    // kGateAttackMs and closes over kGateReleaseMs on an S-shaped curve, at the sample where the
    // note that opens or closes it falls in the block. handleMidi records where in the block the
    // gate opens and closes; applyGate shapes the block's output by it.
    struct GateEvent
    {
        int sample = 0;
        bool open = false;
    };

    static constexpr double kGateAttackMs = 8.0;
    static constexpr double kGateReleaseMs = 120.0;
    static constexpr int kMaxGateEvents = 64;

    void applyGate (float* outL, float* outR, int numFrames, bool openAtStart) noexcept;

    std::array<GateEvent, kMaxGateEvents> gateEvents {};
    int numGateEvents = 0;
    float gateLevel = 0.0f;           // 0 closed to 1 open, before the curve
    float gateAttackStep = 1.0f, gateReleaseStep = 1.0f;

    // The note block as last written to the ring. Guarded by noteWriterBusy, which the audio
    // thread only tries (it never waits) and the other threads take.
    void syncNoteBlock (Ring::AudioBlock&) noexcept;
    void releaseWrittenNotes (Ring::AudioBlock&) noexcept;
    void releaseNotesNow();

    std::atomic<bool> noteWriterBusy { false };
    std::array<std::uint8_t, ring::kMaxNotes> writtenNotes {}, writtenVelocities {};
    int writtenCount = 0;
    std::uint32_t writtenSeq = 0;

    // offline was last written as 1. Written by the audio thread each block, cleared by the
    // thread that releases the notes.
    std::atomic<bool> offlineWritten { false };

    // The host has stopped calling the plugin: set by the message thread once it has released
    // the written notes; the audio thread clears its held notes when it next runs.
    std::atomic<bool> releasedWhileStopped { false };

    // Watching for a host that stops calling processBlock. blockCounter rises on every block
    // and inBlock is set for the length of one, so a long offline wait is not taken for a stop.
    std::atomic<std::uint32_t> blockCounter { 0 };
    std::atomic<bool> inBlock { false };
    std::uint32_t watchedBlockCounter = 0;      // message thread only
    juce::uint32 watchedChangeMs = 0;           // message thread only
    bool stopHandled = false;                   // message thread only
    void watchForHostStop();

    //==============================================================================
    // Offline render state, audio thread only. The engine's liveness is judged here from its
    // alive counter, because the message thread may be held up by the host during a render.
    bool wasOffline = false;
    std::uint64_t offlineAliveValue = 0;
    juce::uint32 offlineAliveChangeMs = 0;
    bool offlineGaveUp = false;                 // a wait ran out
    std::uint32_t offlineGaveUpState = 0;       // engine_state when it did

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
