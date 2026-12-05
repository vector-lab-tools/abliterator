// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// The plugin's side of the ring file shared with the engine (protocol 2, see plugin/RING.md).
//
// The message thread opens, makes and maps the file, retries while it is missing, remaps it
// if the file at the path is replaced, and judges the engine's liveness. The audio thread
// touches the mapping only through Ring::AudioBlock, which is lock-free and allocation-free;
// other threads use it too for short accesses (releasing the held notes when the host stops).
// The note block, the program and the offline flag are written through an AudioBlock. Host
// parameter values are written through writeHostValue, which is lock-free and
// allocation-free and may be called on any thread. The engine's parameter values are read on
// the message thread through readEngineValue.

#pragma once

#include <juce_events/juce_events.h>

#include <atomic>
#include <cstdint>
#include <sys/types.h>

namespace abliterator
{

namespace ring
{
    constexpr std::uint32_t kMagic      = 0x524C4241u; // "ABLR" little-endian
    constexpr std::uint32_t kVersion    = 2;
    constexpr std::uint32_t kSampleRate = 48000;
    constexpr std::uint32_t kChannels   = 2;
    constexpr std::uint32_t kCapacity   = 65536;       // frames
    constexpr std::uint32_t kDefaultTargetLead = 3840; // frames, 80 ms

    constexpr std::size_t kHeaderBytes = 512;
    constexpr std::size_t kFileBytes   = kHeaderBytes + (std::size_t) kCapacity * kChannels * sizeof (float);
    static_assert (kFileBytes == 524800, "ring file size must match RING.md");

    // A protocol-1 file (128-byte header) is this size. It is the wrong size for protocol 2, so
    // it is set to the new size and made again, as any wrong-sized file is.
    constexpr std::size_t kProtocol1FileBytes = 524416;
    static_assert (kProtocol1FileBytes != kFileBytes, "protocol 1 and 2 files must differ in size");

    // Parameter slots: 16 in the file, the first kNumParams used (RING.md, Parameters).
    constexpr int kNumSlots  = 16;
    constexpr int kNumParams = 9;

    // Header offsets in bytes.
    constexpr std::size_t kOffMagic       = 0;
    constexpr std::size_t kOffVersion     = 4;
    constexpr std::size_t kOffSampleRate  = 8;
    constexpr std::size_t kOffChannels    = 12;
    constexpr std::size_t kOffCapacity    = 16;
    constexpr std::size_t kOffEngineState = 20;
    constexpr std::size_t kOffWritePos    = 24;
    constexpr std::size_t kOffReadPos     = 32;
    constexpr std::size_t kOffEngineAlive = 40;
    constexpr std::size_t kOffPluginAlive = 48;
    constexpr std::size_t kOffHostPlaying = 56;
    constexpr std::size_t kOffUnderruns   = 60;
    constexpr std::size_t kOffTargetLead  = 64;
    constexpr std::size_t kOffHostRate    = 68;
    constexpr std::size_t kOffHostValue   = 128;   // f32 x 16, plugin writes
    constexpr std::size_t kOffHostSeq     = 192;   // u32 x 16, plugin writes
    constexpr std::size_t kOffEngineValue = 256;   // f32 x 16, engine writes
    constexpr std::size_t kOffEngineSeq   = 320;   // u32 x 16, engine writes

    constexpr std::size_t kOffNoteSeq     = 384;   // u32, plugin writes
    constexpr std::size_t kOffNoteCount   = 388;   // u32, plugin writes
    constexpr std::size_t kOffNotes       = 392;   // u8 x 32, plugin writes
    constexpr std::size_t kOffVelocities  = 424;   // u8 x 32, plugin writes
    constexpr std::size_t kOffProgramSeq  = 456;   // u32, plugin writes
    constexpr std::size_t kOffProgram     = 460;   // u32, plugin writes
    constexpr std::size_t kOffOffline     = 464;   // u32, plugin writes

    // Held notes: at most this many (RING.md, MIDI).
    constexpr int kMaxNotes = 32;

    static_assert (kOffHostSeq     == kOffHostValue   + kNumSlots * sizeof (float), "RING.md layout");
    static_assert (kOffEngineValue == kOffHostSeq     + kNumSlots * sizeof (std::uint32_t), "RING.md layout");
    static_assert (kOffEngineSeq   == kOffEngineValue + kNumSlots * sizeof (float), "RING.md layout");
    static_assert (kOffNoteSeq     == kOffEngineSeq   + kNumSlots * sizeof (std::uint32_t), "RING.md layout");
    static_assert (kOffNoteCount   == kOffNoteSeq     + sizeof (std::uint32_t), "RING.md layout");
    static_assert (kOffNotes       == kOffNoteCount   + sizeof (std::uint32_t), "RING.md layout");
    static_assert (kOffVelocities  == kOffNotes       + kMaxNotes, "RING.md layout");
    static_assert (kOffProgramSeq  == kOffVelocities  + kMaxNotes, "RING.md layout");
    static_assert (kOffProgram     == kOffProgramSeq  + sizeof (std::uint32_t), "RING.md layout");
    static_assert (kOffOffline     == kOffProgram     + sizeof (std::uint32_t), "RING.md layout");
    static_assert (kOffOffline + sizeof (std::uint32_t) == 468, "RING.md layout");
    static_assert (kOffOffline + sizeof (std::uint32_t) <= kHeaderBytes, "RING.md layout");

    enum EngineState : std::uint32_t
    {
        engineNotRunning = 0,
        engineReady      = 1,
        enginePlaying    = 2
    };
}

class Ring : private juce::Timer
{
public:
    Ring();
    ~Ring() override;

    // A snapshot for the editor, read on the message thread.
    struct Status
    {
        bool mapped = false;
        bool engineAlive = false;
        std::uint32_t engineState = ring::engineNotRunning;
        std::uint64_t writePos = 0;
        std::uint64_t readPos = 0;
        std::uint32_t underruns = 0;
        std::uint32_t targetLead = 0;
        std::uint32_t hostRate = 0;
    };

    Status getStatus() const;

    // Whether the engine's alive counter has changed within the last 500 ms of the plugin's
    // clock. Updated by the message-thread timer; safe to read on any thread.
    bool isEngineAlive() const noexcept { return engineAlive.load (std::memory_order_relaxed); }

    // Host writes are closed until the plugin has taken the engine's published values for the
    // current file (see AbliteratorProcessor::syncWithEngine). The ring closes them whenever a
    // new file is mapped, the header goes bad or is made again, and while the engine is not
    // alive. openHostWrites is called on the message thread; the test is safe on any thread.
    bool hostWritesAreOpen() const noexcept { return hostWritesOpen.load (std::memory_order_acquire); }
    void openHostWrites() noexcept;

    // Writes host_value[slot], then raises host_seq[slot] with release ordering. Returns false,
    // writing nothing, when host writes are closed or no good mapping is present. Lock-free and
    // allocation-free; callable on any thread, including the audio thread.
    bool writeHostValue (int slot, float value) noexcept;

    // Reads engine_seq[slot] with acquire ordering, then engine_value[slot]. Returns false when
    // no good mapping is present. Message thread only.
    bool readEngineValue (int slot, std::uint32_t& seq, float& value) const noexcept;

    // Access to the mapping for a short stretch: one real-time processBlock, or one poll of an
    // offline wait. While it exists the message thread does not unmap the mapping it holds, so
    // it is never held across a sleep. Usable on any thread; lock-free and allocation-free.
    class AudioBlock
    {
    public:
        explicit AudioBlock (Ring&) noexcept;
        ~AudioBlock() noexcept;

        AudioBlock (const AudioBlock&) = delete;
        AudioBlock& operator= (const AudioBlock&) = delete;

        // True when a mapping is present and its header carries the right magic and version.
        bool isValid() const noexcept { return base != nullptr; }

        void raisePluginAlive() noexcept;
        void setHostRate (std::uint32_t rate) noexcept;
        void setHostPlaying (bool playing) noexcept;
        void raiseUnderruns() noexcept;
        void setOffline (bool offline) noexcept;
        std::uint32_t getEngineState() const noexcept;
        std::uint64_t getEngineAliveCounter() const noexcept;

        // The frames the next read would find: write_pos (acquire) less read_pos, after the
        // overrun rule. 0 when no good mapping is present.
        std::uint64_t availableFrames() const noexcept;

        // note_seq as the file holds it. The plugin is its only writer.
        std::uint32_t getNoteSeq() const noexcept;

        // Writes notes[] and velocities[] (count entries, the rest zeroed), then note_count,
        // then raises note_seq with release ordering. count is clamped to 0..kMaxNotes. Returns
        // the new note_seq, or 0 when no good mapping is present (nothing written).
        std::uint32_t writeNotes (const std::uint8_t* notes, const std::uint8_t* velocities, int count) noexcept;

        // Writes program (0 to 127), then raises program_seq with release ordering. Returns
        // false when no good mapping is present.
        bool writeProgram (int program) noexcept;

        // Copies up to `frames` frames from the ring into L and R, advances read_pos, and
        // returns the number of frames copied. Applies the overrun rule first.
        int read (float* left, float* right, int frames) noexcept;

    private:
        Ring& owner;
        unsigned char* base = nullptr;
    };

private:
    struct Mapping
    {
        int fd = -1;
        unsigned char* base = nullptr;
        dev_t device = 0;
        ino_t inode = 0;
    };

    void timerCallback() override;

    bool tryOpen();
    void retireCurrent();
    void freeRetiredIfIdle();
    static void unmap (Mapping*);
    static bool headerIsGood (const unsigned char* base) noexcept;
    static void makeInPlace (unsigned char* base) noexcept;
    static juce::String ringPath();

    std::atomic<Mapping*> current { nullptr };

    // Threads inside an access to the mapping (an AudioBlock, or a writeHostValue call). The
    // message thread frees a retired mapping only when this is zero.
    std::atomic<int> accessCount { 0 };
    Mapping* retired = nullptr;

    std::atomic<bool> hostWritesOpen { false };

    std::atomic<bool> engineAlive { false };
    std::uint64_t lastEngineAliveValue = 0;
    juce::uint32 lastEngineAliveChangeMs = 0;
    bool haveEngineAliveValue = false;

    // Time at which a right-sized file with a bad header was first seen, or 0. A bad header
    // on a right-sized file may be the engine in the middle of making it, so the plugin waits
    // before making it itself.
    juce::uint32 badHeaderSinceMs = 0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (Ring)
};

} // namespace abliterator
