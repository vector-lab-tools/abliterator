// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

// The plugin's side of the ring file shared with the engine (protocol 1, see plugin/RING.md).
//
// The message thread opens, makes and maps the file, retries while it is missing, remaps it
// if the file at the path is replaced, and judges the engine's liveness. The audio thread
// touches the mapping only through Ring::AudioBlock, which is lock-free and allocation-free.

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
    constexpr std::uint32_t kVersion    = 1;
    constexpr std::uint32_t kSampleRate = 48000;
    constexpr std::uint32_t kChannels   = 2;
    constexpr std::uint32_t kCapacity   = 65536;       // frames
    constexpr std::uint32_t kDefaultTargetLead = 3840; // frames, 80 ms

    constexpr std::size_t kHeaderBytes = 128;
    constexpr std::size_t kFileBytes   = kHeaderBytes + (std::size_t) kCapacity * kChannels * sizeof (float);
    static_assert (kFileBytes == 524416, "ring file size must match RING.md");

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

    // Audio-thread access to the mapping for the length of one processBlock. Construct it at
    // the top of the block and let it go at the end. While it exists the message thread does
    // not unmap the mapping it holds.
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
        std::uint32_t getEngineState() const noexcept;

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
    std::atomic<bool> audioBusy { false };
    Mapping* retired = nullptr;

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
