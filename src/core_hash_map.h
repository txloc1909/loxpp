#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <utility>

// CoreHashMap<Entry, Policy, Alloc>
// Shared open-addressing hash map used by both Table and ObjMap.
//
// Policy must provide:
//   static bool isEmpty(const Entry&)
//   static bool isTombstone(const Entry&)
//   static void makeTombstone(Entry&)
//   static uint32_t hashOf(const Entry&)   // hash of the entry's key
//   static bool keyMatch(const Entry& slot, const Entry& needle)

template <typename Entry, typename Policy, typename Alloc>
class CoreHashMap {
    using Traits = std::allocator_traits<Alloc>;

    // Its own buffer, not a std::vector: the size of the buffer never differs
    // from its capacity, and each instance, class and Map holds one of these,
    // so the spare pointer of a vector costs 8 bytes in each of them.
    Alloc m_alloc;
    Entry* m_buckets{nullptr};
    int m_cap{0};
    int m_count{0};
    int m_dead{0};
    std::uint32_t m_rehashes{0};

    // Works for both Entry* and const Entry* by template deduction on E.
    template <typename E, typename KeyMatch>
    static E* findSlotIn(E* data, int cap, uint32_t hash, KeyMatch match) {
        // cap is always a power of two (grow() doubles from 8), so the index
        // reduction is a bitmask rather than a per-probe hardware divide.
        uint32_t idx = hash & (static_cast<uint32_t>(cap) - 1);
        E* tombstone = nullptr;
        for (;;) {
            E* e = &data[idx];
            if (Policy::isEmpty(*e)) {
                return tombstone != nullptr ? tombstone : e;
            }
            if (Policy::isTombstone(*e)) {
                if (tombstone == nullptr) {
                    tombstone = e;
                }
            } else if (match(*e)) {
                return e;
            }
            idx = (idx + 1) & (static_cast<uint32_t>(cap) - 1);
        }
    }

    // Doubles the buckets and drops the tombstones. The allocation can
    // collect (VmAllocator). The old buffer stays valid while it runs, and
    // the live entries are read after it, because the sweep removes Strings
    // from the intern table.
    void grow() {
        const int newCap = m_cap < 8 ? 8 : m_cap * 2;
        Entry* fresh =
            Traits::allocate(m_alloc, static_cast<std::size_t>(newCap));
        std::uninitialized_fill_n(fresh, newCap, Entry{});
        int saved = 0;
        for (int i = 0; i < m_cap; ++i) {
            const Entry& e = m_buckets[i];
            if (Policy::isEmpty(e) || Policy::isTombstone(e)) {
                continue;
            }
            Entry* dest = findSlotIn(
                fresh, newCap, Policy::hashOf(e),
                [&](const Entry& s) { return Policy::keyMatch(s, e); });
            *dest = e;
            ++saved;
        }
        release();
        m_buckets = fresh;
        m_cap = newCap;
        m_count = saved;
        m_dead = 0;
        ++m_rehashes;
    }

    void release() noexcept {
        if (m_buckets != nullptr) {
            std::destroy_n(m_buckets, m_cap);
            Traits::deallocate(m_alloc, m_buckets,
                               static_cast<std::size_t>(m_cap));
        }
    }

  public:
    static constexpr double MAX_LOAD = 0.75;

    explicit CoreHashMap(Alloc alloc) : m_alloc(std::move(alloc)) {}
    ~CoreHashMap() { release(); }
    CoreHashMap(const CoreHashMap&) = delete;
    CoreHashMap& operator=(const CoreHashMap&) = delete;

    [[nodiscard]] Alloc allocator() const { return m_alloc; }

    // Returns a pointer to the live matching entry, or nullptr if not found.
    template <typename KeyMatch>
    [[nodiscard]] const Entry* find(uint32_t hash, KeyMatch match) const {
        if (m_cap == 0) {
            return nullptr;
        }
        const Entry* slot = findSlotIn(static_cast<const Entry*>(m_buckets),
                                       m_cap, hash, match);
        if (Policy::isEmpty(*slot) || Policy::isTombstone(*slot)) {
            return nullptr;
        }
        return slot;
    }

    // Mutable variant of find(), so the VM map path can update a matched entry
    // in place after a key-equality callback that may have failed: the caller
    // must not insert when the callback set its failure flag.
    template <typename KeyMatch>
    Entry* findMutable(uint32_t hash, KeyMatch match) {
        if (m_cap == 0) {
            return nullptr;
        }
        Entry* slot = findSlotIn(m_buckets, m_cap, hash, match);
        if (Policy::isEmpty(*slot) || Policy::isTombstone(*slot)) {
            return nullptr;
        }
        return slot;
    }

    // Tombstone a specific live entry, from findMutable. Returns nothing; the
    // caller owns the entry's identity.
    void removeAt(Entry* slot) {
        Policy::makeTombstone(*slot);
        --m_count;
        ++m_dead;
    }

    // Grows now if the next set would grow. A set after this call does not
    // allocate, so no collection can start between a barrier and the store.
    void ensureRoom() {
        if (m_count + m_dead + 1 > static_cast<int>(m_cap * MAX_LOAD)) {
            grow();
        }
    }

    // Insert or update entry e. Returns true if e's key was newly inserted.
    // May grow (and re-allocate via Alloc) when the load factor is exceeded.
    bool set(const Entry& e) {
        return set(e, [&](const Entry& s) { return Policy::keyMatch(s, e); });
    }

    // Insert or update entry e with an explicit key-equality predicate. The
    // VM map path uses this so an Instance key can dispatch user __eq__.
    template <typename KeyMatch>
    bool set(const Entry& e, KeyMatch match) {
        ensureRoom();
        Entry* slot = findSlotIn(m_buckets, m_cap, Policy::hashOf(e), match);
        const bool wasEmpty = Policy::isEmpty(*slot);
        const bool wasTombstone = !wasEmpty && Policy::isTombstone(*slot);
        if (wasEmpty || wasTombstone) {
            ++m_count;
        }
        if (wasTombstone) {
            --m_dead;
        }
        *slot = e;
        return wasEmpty || wasTombstone;
    }

    // Mark the entry matching hash+match as a tombstone. Returns true if found.
    template <typename KeyMatch>
    bool remove(uint32_t hash, KeyMatch match) {
        if (m_count == 0) {
            return false;
        }
        Entry* slot = findSlotIn(m_buckets, m_cap, hash, match);
        if (Policy::isEmpty(*slot) || Policy::isTombstone(*slot)) {
            return false;
        }
        Policy::makeTombstone(*slot);
        --m_count;
        ++m_dead;
        return true;
    }

    // Iterate live entries.
    template <typename F>
    void forEach(F&& fn) const {
        for (int i = 0; i < m_cap; ++i) {
            const Entry& e = m_buckets[i];
            if (!Policy::isEmpty(e) && !Policy::isTombstone(e)) {
                fn(e);
            }
        }
    }

    // Calls fn for each live entry of the buckets [from, to), and returns the
    // index of the first bucket that it did not visit. A collector that traces
    // a large map in parts keeps this index between its steps, and starts
    // again when rehashes() changes.
    template <typename F>
    int forEachRange(int from, int to, F&& fn) const {
        int end = to < m_cap ? to : m_cap;
        for (int i = from; i < end; ++i) {
            const Entry& e = m_buckets[i];
            if (!Policy::isEmpty(e) && !Policy::isTombstone(e)) {
                fn(e);
            }
        }
        return end < from ? from : end;
    }

    // Mark live entries matching shouldRemove as tombstones.
    template <typename Pred>
    void removeIf(Pred shouldRemove) {
        for (int i = 0; i < m_cap; ++i) {
            Entry& e = m_buckets[i];
            if (!Policy::isEmpty(e) && !Policy::isTombstone(e) &&
                shouldRemove(e)) {
                Policy::makeTombstone(e);
                --m_count;
                ++m_dead;
            }
        }
    }

    [[nodiscard]] int count() const { return m_count; }
    [[nodiscard]] int capacity() const { return m_cap; }
    // The number of rehashes so far. A rehash moves the entries, and a
    // shrink and a growth can bring the capacity back to an earlier value,
    // so a reader that keeps a bucket index while the table can change
    // compares this, not the capacity.
    [[nodiscard]] std::uint32_t rehashes() const { return m_rehashes; }
    [[nodiscard]] const Entry* entryAt(int i) const { return &m_buckets[i]; }
};
