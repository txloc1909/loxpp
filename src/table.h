#pragma once

#include <cstdint>
#include <string_view>
#include <vector>

#include "core_hash_map.h"
#include "value.h"
#include "vm_allocator.h"

struct Entry {
    ObjString* key{nullptr};
    Value value{Nil{}};
};

struct TablePolicy {
    static bool isEmpty(const Entry& e) {
        return e.key == nullptr && is<Nil>(e.value);
    }
    static bool isTombstone(const Entry& e) {
        return e.key == nullptr && !is<Nil>(e.value);
    }
    static void makeTombstone(Entry& e) {
        e.key = nullptr;
        e.value = Value{true};
    }
    static uint32_t hashOf(const Entry& e) {
        // forEach only yields live entries, so e.key is never null here.
        // NOLINTNEXTLINE(clang-analyzer-core.NullDereference)
        return e.key->hash;
    }
    static bool keyMatch(const Entry& slot, const Entry& needle) {
        return slot.key == needle.key;
    }
};

class Table {
    using Map = CoreHashMap<Entry, TablePolicy, VmAllocator<Entry>>;
    Map m_map;

  public:
    explicit Table(VmAllocator<Entry> alloc);

    [[nodiscard]] VmAllocator<Entry> allocator() const {
        return m_map.allocator();
    }

    // See CoreHashMap::ensureRoom.
    void ensureRoom() { m_map.ensureRoom(); }
    // See CoreHashMap::sparse and CoreHashMap::shrinkIfSparse.
    [[nodiscard]] bool sparse() const { return m_map.sparse(); }
    void shrinkIfSparse() { m_map.shrinkIfSparse(); }

    bool set(ObjString* key, Value value);
    bool get(ObjString* key, Value& out) const;
    bool del(ObjString* key);
    void addAll(const Table& from);
    ObjString* findString(const char* chars, int length, uint32_t hash) const;
    // Removes every entry whose key `drop(key)` says to drop.
    template <typename F>
    void removeKeysIf(F&& drop) {
        m_map.removeIf([&drop](const Entry& e) { return drop(e.key); });
    }

    template <typename F>
    void forEach(F&& fn) const {
        m_map.forEach([&fn](const Entry& e) { fn(e.key, e.value); });
    }

    // The number of buckets.
    [[nodiscard]] int capacity() const { return m_map.capacity(); }
    // See CoreHashMap::rehashes.
    [[nodiscard]] std::uint32_t rehashes() const { return m_map.rehashes(); }
    // fn(key, value) for each live entry of the buckets [from, to). Returns
    // the first bucket that it did not visit.
    template <typename F>
    int forEachRange(int from, int to, F&& fn) const {
        return m_map.forEachRange(
            from, to, [&fn](const Entry& e) { fn(e.key, e.value); });
    }
};

// hashString is defined inline in object.h; declared here for callers that
// include table.h without object.h.
uint32_t hashString(std::string_view s);
