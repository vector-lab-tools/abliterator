// Abliterator
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later

#include "Ring.h"

#include <algorithm>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <pwd.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

namespace abliterator
{

namespace
{
    // Header fields are accessed with the __atomic builtins, which work on plain memory in the
    // mapping. Every field is aligned to its size (RING.md), and the mapping is page-aligned.
    template <typename T>
    T* fieldPtr (unsigned char* base, std::size_t offset) noexcept
    {
        return static_cast<T*> (static_cast<void*> (base + offset));
    }

    template <typename T>
    const T* fieldPtr (const unsigned char* base, std::size_t offset) noexcept
    {
        return static_cast<const T*> (static_cast<const void*> (base + offset));
    }

    template <typename T>
    T loadAcquire (const unsigned char* base, std::size_t offset) noexcept
    {
        return __atomic_load_n (fieldPtr<T> (base, offset), __ATOMIC_ACQUIRE);
    }

    template <typename T>
    T loadRelaxed (const unsigned char* base, std::size_t offset) noexcept
    {
        return __atomic_load_n (fieldPtr<T> (base, offset), __ATOMIC_RELAXED);
    }

    template <typename T>
    void storeRelease (unsigned char* base, std::size_t offset, T value) noexcept
    {
        __atomic_store_n (fieldPtr<T> (base, offset), value, __ATOMIC_RELEASE);
    }

    template <typename T>
    void storeRelaxed (unsigned char* base, std::size_t offset, T value) noexcept
    {
        __atomic_store_n (fieldPtr<T> (base, offset), value, __ATOMIC_RELAXED);
    }

    template <typename T>
    void increment (unsigned char* base, std::size_t offset) noexcept
    {
        __atomic_fetch_add (fieldPtr<T> (base, offset), (T) 1, __ATOMIC_RELAXED);
    }

    // Parameter values are float32 in the file, moved as their 32-bit patterns so that the
    // integer atomic builtins apply.
    void storeFloatRelaxed (unsigned char* base, std::size_t offset, float value) noexcept
    {
        std::uint32_t bits = 0;
        std::memcpy (&bits, &value, sizeof (bits));
        storeRelaxed<std::uint32_t> (base, offset, bits);
    }

    float loadFloatRelaxed (const unsigned char* base, std::size_t offset) noexcept
    {
        const auto bits = loadRelaxed<std::uint32_t> (base, offset);
        float value = 0.0f;
        std::memcpy (&value, &bits, sizeof (value));
        return value;
    }

    constexpr juce::uint32 kAliveWindowMs = 500;   // RING.md liveness window
    constexpr juce::uint32 kBadHeaderWaitMs = 500; // wait before making a right-sized file with a bad header
    constexpr int kTimerHz = 10;
}

//==============================================================================
Ring::Ring()
{
    tryOpen();
    startTimerHz (kTimerHz);
}

Ring::~Ring()
{
    stopTimer();

    if (auto* m = current.exchange (nullptr))
    {
        // The host's transport is no longer reaching the engine through this instance.
        if (headerIsGood (m->base))
            storeRelease<std::uint32_t> (m->base, ring::kOffHostPlaying, 0u);

        unmap (m);
    }

    unmap (retired);
    retired = nullptr;
}

//==============================================================================
juce::String Ring::ringPath()
{
    // The account's home directory from the password database, so the path does not depend on
    // the host's environment. HOME is the fallback. Worked out once, on the message thread.
    static const juce::String path = []
    {
        juce::String home;

        if (const auto* pw = ::getpwuid (::getuid()); pw != nullptr && pw->pw_dir != nullptr)
            home = juce::String::fromUTF8 (pw->pw_dir);

        if (home.isEmpty())
            if (const char* env = std::getenv ("HOME"))
                home = juce::String::fromUTF8 (env);

        return home + "/Library/Application Support/Abliterator/plugin.ring";
    }();

    return path;
}

bool Ring::headerIsGood (const unsigned char* base) noexcept
{
    if (base == nullptr)
        return false;

    // magic is written last by the maker, so it is read first with acquire ordering.
    if (loadAcquire<std::uint32_t> (base, ring::kOffMagic) != ring::kMagic)
        return false;

    return loadRelaxed<std::uint32_t> (base, ring::kOffVersion)    == ring::kVersion
        && loadRelaxed<std::uint32_t> (base, ring::kOffSampleRate) == ring::kSampleRate
        && loadRelaxed<std::uint32_t> (base, ring::kOffChannels)   == ring::kChannels
        && loadRelaxed<std::uint32_t> (base, ring::kOffCapacity)   == ring::kCapacity;
}

void Ring::makeInPlace (unsigned char* base) noexcept
{
    // Clear magic first so the other side sees the file as unmade while it is being made.
    storeRelease<std::uint32_t> (base, ring::kOffMagic, 0u);

    std::memset (base + sizeof (std::uint32_t), 0, ring::kFileBytes - sizeof (std::uint32_t));

    storeRelaxed<std::uint32_t> (base, ring::kOffVersion,    ring::kVersion);
    storeRelaxed<std::uint32_t> (base, ring::kOffSampleRate, ring::kSampleRate);
    storeRelaxed<std::uint32_t> (base, ring::kOffChannels,   ring::kChannels);
    storeRelaxed<std::uint32_t> (base, ring::kOffCapacity,   ring::kCapacity);
    storeRelaxed<std::uint32_t> (base, ring::kOffTargetLead, ring::kDefaultTargetLead);

    // A full barrier, then magic last.
    __atomic_thread_fence (__ATOMIC_SEQ_CST);
    storeRelease<std::uint32_t> (base, ring::kOffMagic, ring::kMagic);
}

void Ring::unmap (Mapping* m)
{
    if (m == nullptr)
        return;

    if (m->base != nullptr)
        ::munmap (m->base, ring::kFileBytes);

    delete m;
}

//==============================================================================
bool Ring::tryOpen()
{
    // A mapping waiting to be freed blocks a new swap, so at most two mappings exist.
    if (retired != nullptr)
        return false;

    const auto path = ringPath();
    const juce::File file (path);
    file.getParentDirectory().createDirectory();

    const int fd = ::open (path.toRawUTF8(), O_RDWR | O_CREAT | O_CLOEXEC, 0644);

    if (fd < 0)
        return false;

    struct stat st {};

    if (::fstat (fd, &st) != 0)
    {
        ::close (fd);
        return false;
    }

    const bool rightSize = (std::size_t) st.st_size == ring::kFileBytes;

    // A file of the wrong size (including a protocol-1 file, kProtocol1FileBytes) is set to the
    // full size and made. A right-sized file is never truncated.
    if (! rightSize && ::ftruncate (fd, (off_t) ring::kFileBytes) != 0)
    {
        ::close (fd);
        return false;
    }

    void* addr = ::mmap (nullptr, ring::kFileBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    ::close (fd);

    if (addr == MAP_FAILED)
        return false;

    auto* base = static_cast<unsigned char*> (addr);

    if (! rightSize)
    {
        makeInPlace (base);
        badHeaderSinceMs = 0;
    }
    else if (! headerIsGood (base))
    {
        const auto now = juce::Time::getMillisecondCounter();

        if (badHeaderSinceMs == 0)
            badHeaderSinceMs = now == 0 ? 1u : now;

        if (now - badHeaderSinceMs < kBadHeaderWaitMs)
        {
            ::munmap (base, ring::kFileBytes);
            return false;
        }

        makeInPlace (base);
        badHeaderSinceMs = 0;
    }
    else
    {
        badHeaderSinceMs = 0;
    }

    auto* m = new Mapping();
    m->base = base;
    m->device = st.st_dev;
    m->inode = st.st_ino;

    // Host writes stay closed until the plugin has taken the engine's values from this file.
    hostWritesOpen.store (false, std::memory_order_seq_cst);

    // Publish the new mapping. The old one, if any, is freed once no thread is inside an
    // access to it (see AudioBlock and writeHostValue).
    retired = current.exchange (m, std::memory_order_seq_cst);
    haveEngineAliveValue = false;
    engineAlive.store (false, std::memory_order_relaxed);
    freeRetiredIfIdle();
    return true;
}

void Ring::freeRetiredIfIdle()
{
    // A thread raises accessCount (seq_cst) before it loads `current` (seq_cst), and the swap
    // above is seq_cst too. If accessCount reads zero after the swap, any access that starts
    // later loads the new mapping, so the retired one is unused.
    if (retired != nullptr && accessCount.load (std::memory_order_seq_cst) == 0)
    {
        unmap (retired);
        retired = nullptr;
    }
}

void Ring::timerCallback()
{
    freeRetiredIfIdle();

    auto* m = current.load (std::memory_order_seq_cst);

    if (m == nullptr)
    {
        tryOpen();
        return;
    }

    // Remap if the file at the path is gone, is a different file, or has the wrong size.
    // A shrunk file would fault the mapping, so a wrong size is set right as soon as it is seen.
    struct stat st {};
    const auto path = ringPath();

    if (::stat (path.toRawUTF8(), &st) != 0
        || st.st_dev != m->device
        || st.st_ino != m->inode
        || (std::size_t) st.st_size != ring::kFileBytes)
    {
        // The old mapping is not touched here: a shrunk file would fault it.
        tryOpen();
        return;
    }

    if (! headerIsGood (m->base))
    {
        // Another maker may be part way through. If the header stays bad, make it here.
        hostWritesOpen.store (false, std::memory_order_seq_cst);
        const auto now = juce::Time::getMillisecondCounter();

        if (badHeaderSinceMs == 0)
            badHeaderSinceMs = now == 0 ? 1u : now;
        else if (now - badHeaderSinceMs >= kBadHeaderWaitMs)
        {
            makeInPlace (m->base);
            badHeaderSinceMs = 0;
        }

        haveEngineAliveValue = false;
        engineAlive.store (false, std::memory_order_relaxed);
        return;
    }

    badHeaderSinceMs = 0;

    // Engine liveness: its counter must have changed within the last 500 ms of this clock.
    // The first value seen after (re)mapping gives no evidence either way.
    const auto value = loadAcquire<std::uint64_t> (m->base, ring::kOffEngineAlive);
    const auto now = juce::Time::getMillisecondCounter();

    if (! haveEngineAliveValue)
    {
        haveEngineAliveValue = true;
        lastEngineAliveValue = value;
        lastEngineAliveChangeMs = now - (kAliveWindowMs + 1);
    }
    else if (value != lastEngineAliveValue)
    {
        lastEngineAliveValue = value;
        lastEngineAliveChangeMs = now;
    }

    const bool alive = now - lastEngineAliveChangeMs <= kAliveWindowMs;
    engineAlive.store (alive, std::memory_order_relaxed);

    // Nothing reads host values while the engine is away, and a value written then would reach
    // the engine as a change when it starts. The plugin takes the engine's values again when it
    // is next seen alive.
    if (! alive)
        hostWritesOpen.store (false, std::memory_order_seq_cst);
}

void Ring::openHostWrites() noexcept
{
    hostWritesOpen.store (true, std::memory_order_release);
}

bool Ring::writeHostValue (int slot, float value) noexcept
{
    if (slot < 0 || slot >= ring::kNumSlots || ! hostWritesAreOpen())
        return false;

    accessCount.fetch_add (1, std::memory_order_seq_cst);
    bool written = false;

    if (auto* m = current.load (std::memory_order_seq_cst);
        m != nullptr && headerIsGood (m->base) && hostWritesAreOpen())
    {
        const auto index = (std::size_t) slot;
        storeFloatRelaxed (m->base, ring::kOffHostValue + index * sizeof (float), value);
        __atomic_fetch_add (fieldPtr<std::uint32_t> (m->base, ring::kOffHostSeq + index * sizeof (std::uint32_t)),
                            1u, __ATOMIC_RELEASE);
        written = true;
    }

    accessCount.fetch_sub (1, std::memory_order_release);
    return written;
}

bool Ring::readEngineValue (int slot, std::uint32_t& seq, float& value) const noexcept
{
    // Message thread: the only thread that swaps or frees mappings.
    if (slot < 0 || slot >= ring::kNumSlots)
        return false;

    const auto* m = current.load (std::memory_order_seq_cst);

    if (m == nullptr || ! headerIsGood (m->base))
        return false;

    const auto index = (std::size_t) slot;
    seq   = loadAcquire<std::uint32_t> (m->base, ring::kOffEngineSeq + index * sizeof (std::uint32_t));
    value = loadFloatRelaxed (m->base, ring::kOffEngineValue + index * sizeof (float));
    return true;
}

//==============================================================================
Ring::Status Ring::getStatus() const
{
    // Called on the message thread, which is the only thread that swaps or frees mappings.
    Status s;
    const auto* m = current.load (std::memory_order_seq_cst);

    if (m == nullptr || ! headerIsGood (m->base))
        return s;

    const auto* base = m->base;
    s.mapped      = true;
    s.engineAlive = engineAlive.load (std::memory_order_relaxed);
    s.engineState = loadAcquire<std::uint32_t> (base, ring::kOffEngineState);
    s.writePos    = loadAcquire<std::uint64_t> (base, ring::kOffWritePos);
    s.readPos     = loadAcquire<std::uint64_t> (base, ring::kOffReadPos);
    s.underruns   = loadRelaxed<std::uint32_t> (base, ring::kOffUnderruns);
    s.targetLead  = loadRelaxed<std::uint32_t> (base, ring::kOffTargetLead);
    s.hostRate    = loadRelaxed<std::uint32_t> (base, ring::kOffHostRate);
    return s;
}

//==============================================================================
Ring::AudioBlock::AudioBlock (Ring& r) noexcept
    : owner (r)
{
    owner.accessCount.fetch_add (1, std::memory_order_seq_cst);

    if (auto* m = owner.current.load (std::memory_order_seq_cst); m != nullptr && headerIsGood (m->base))
        base = m->base;
}

Ring::AudioBlock::~AudioBlock() noexcept
{
    owner.accessCount.fetch_sub (1, std::memory_order_release);
}

void Ring::AudioBlock::raisePluginAlive() noexcept
{
    if (base != nullptr)
        increment<std::uint64_t> (base, ring::kOffPluginAlive);
}

void Ring::AudioBlock::setHostRate (std::uint32_t rate) noexcept
{
    if (base != nullptr)
        storeRelaxed<std::uint32_t> (base, ring::kOffHostRate, rate);
}

void Ring::AudioBlock::setHostPlaying (bool playing) noexcept
{
    if (base != nullptr)
        storeRelease<std::uint32_t> (base, ring::kOffHostPlaying, playing ? 1u : 0u);
}

void Ring::AudioBlock::raiseUnderruns() noexcept
{
    if (base != nullptr)
        increment<std::uint32_t> (base, ring::kOffUnderruns);
}

void Ring::AudioBlock::setOffline (bool offline) noexcept
{
    if (base != nullptr)
        storeRelease<std::uint32_t> (base, ring::kOffOffline, offline ? 1u : 0u);
}

std::uint32_t Ring::AudioBlock::getEngineState() const noexcept
{
    return base != nullptr ? loadAcquire<std::uint32_t> (base, ring::kOffEngineState)
                           : (std::uint32_t) ring::engineNotRunning;
}

std::uint64_t Ring::AudioBlock::getEngineAliveCounter() const noexcept
{
    return base != nullptr ? loadAcquire<std::uint64_t> (base, ring::kOffEngineAlive) : 0;
}

std::uint64_t Ring::AudioBlock::availableFrames() const noexcept
{
    if (base == nullptr)
        return 0;

    const auto writePos = loadAcquire<std::uint64_t> (base, ring::kOffWritePos);
    const auto readPos = loadRelaxed<std::uint64_t> (base, ring::kOffReadPos);

    // The same rules as read(): positions that went backwards leave nothing to read, and an
    // overrun leaves the target lead.
    if (writePos < readPos)
        return 0;

    if (writePos - readPos > ring::kCapacity)
    {
        auto lead = loadRelaxed<std::uint32_t> (base, ring::kOffTargetLead);
        return (lead == 0 || lead > ring::kCapacity) ? ring::kDefaultTargetLead : lead;
    }

    return writePos - readPos;
}

std::uint32_t Ring::AudioBlock::getNoteSeq() const noexcept
{
    return base != nullptr ? loadRelaxed<std::uint32_t> (base, ring::kOffNoteSeq) : 0;
}

std::uint32_t Ring::AudioBlock::writeNotes (const std::uint8_t* notes, const std::uint8_t* velocities, int count) noexcept
{
    if (base == nullptr)
        return 0;

    count = std::clamp (count, 0, ring::kMaxNotes);

    for (int i = 0; i < ring::kMaxNotes; ++i)
    {
        const bool held = i < count;
        storeRelaxed<std::uint8_t> (base, ring::kOffNotes + (std::size_t) i, held ? notes[i] : (std::uint8_t) 0);
        storeRelaxed<std::uint8_t> (base, ring::kOffVelocities + (std::size_t) i, held ? velocities[i] : (std::uint8_t) 0);
    }

    storeRelaxed<std::uint32_t> (base, ring::kOffNoteCount, (std::uint32_t) count);

    // The release on the sequence number publishes the notes and the count before it.
    return __atomic_add_fetch (fieldPtr<std::uint32_t> (base, ring::kOffNoteSeq), 1u, __ATOMIC_RELEASE);
}

bool Ring::AudioBlock::writeProgram (int program) noexcept
{
    if (base == nullptr)
        return false;

    storeRelaxed<std::uint32_t> (base, ring::kOffProgram, (std::uint32_t) std::clamp (program, 0, 127));
    __atomic_fetch_add (fieldPtr<std::uint32_t> (base, ring::kOffProgramSeq), 1u, __ATOMIC_RELEASE);
    return true;
}

int Ring::AudioBlock::read (float* left, float* right, int frames) noexcept
{
    if (base == nullptr || frames <= 0)
        return 0;

    const auto writePos = loadAcquire<std::uint64_t> (base, ring::kOffWritePos);
    auto readPos = loadRelaxed<std::uint64_t> (base, ring::kOffReadPos); // the plugin is its only writer

    if (writePos < readPos)
    {
        // Positions went backwards: the file was made again. Start from the engine's position.
        readPos = writePos;
    }
    else if (writePos - readPos > ring::kCapacity)
    {
        // The plugin was away: skip to the engine's target lead behind write_pos.
        auto lead = loadRelaxed<std::uint32_t> (base, ring::kOffTargetLead);

        if (lead == 0 || lead > ring::kCapacity)
            lead = ring::kDefaultTargetLead;

        readPos = writePos - lead;
    }

    const auto available = writePos - readPos;
    const auto count = (int) std::min<std::uint64_t> (available, (std::uint64_t) frames);

    const auto* samples = static_cast<const float*> (static_cast<const void*> (base + ring::kHeaderBytes));
    auto index = (std::uint32_t) (readPos % ring::kCapacity);

    for (int i = 0; i < count; ++i)
    {
        const auto* frame = samples + (std::size_t) index * ring::kChannels;
        left[i]  = frame[0];
        right[i] = frame[1];

        if (++index == ring::kCapacity)
            index = 0;
    }

    storeRelease<std::uint64_t> (base, ring::kOffReadPos, readPos + (std::uint64_t) count);
    return count;
}

} // namespace abliterator
