#include <gtest/gtest.h>

#include <algorithm>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "memory_manager.h"
#include "object.h"
#include "stw_collector.h"
#include "table.h"
#include "value.h"

// Fake hash for tests: returns the first byte of the string (0 for empty).
static uint32_t fakeHash(const char* key, int length) {
    if (length == 0)
        return 0u;
    return static_cast<uint32_t>(static_cast<unsigned char>(key[0]));
}

static ObjString* mkstr(MemoryManager& mm, const std::string& s) {
    ObjString* obj = mm.makeString(s);
    obj->hash = fakeHash(s.c_str(), static_cast<int>(s.size()));
    // The intern table is not a GC root (MemoryManager::removeWhiteStrings),
    // so under LOXPP_STRESS_GC the next allocation would free a string held
    // only by a C++ local. Root it for the rest of the test.
    mm.pushTempRoot(obj);
    return obj;
}

class TableTest : public ::testing::Test {
  protected:
    MemoryManager mm;
    Table table{VmAllocator<Entry>{&mm}};

    ObjString* str(const std::string& s) { return mkstr(mm, s); }

    std::pair<ObjString*, ObjString*> collidingPair() {
        return {str("aardvark"), str("antelope")};
    }

    std::vector<ObjString*> collidingN(int n) {
        std::vector<ObjString*> keys;
        for (int i = 0; i < n; ++i)
            keys.push_back(str("a" + std::to_string(i)));
        return keys;
    }
};

// ============================================================
// 1. ObjString hash field
// ============================================================

TEST(HashFieldTest, SameContentSameHash) {
    MemoryManager mm;
    ObjString* a = mkstr(mm, "hello");
    ObjString* b = mkstr(mm, "hello");
    EXPECT_EQ(a->hash, b->hash);
}

TEST(HashFieldTest, EmptyStringNoCrash) {
    MemoryManager mm;
    ObjString* obj = mkstr(mm, "");
    EXPECT_EQ(obj->hash, 0u);
}

// ============================================================
// 2. Table construction / destruction
// ============================================================

TEST(TableLifecycleTest, DefaultConstructedTableIsEmpty) {
    MemoryManager mm;
    Table t{VmAllocator<Entry>{&mm}};
    EXPECT_EQ(t.findString("anything", 8, 12345u), nullptr);
}

TEST(TableLifecycleTest, DestructorNoCrashOnEmpty) {
    MemoryManager mm;
    Table t{VmAllocator<Entry>{&mm}};
}

TEST(TableLifecycleTest, DestructorNoCrashAfterInserts) {
    MemoryManager mm;
    Table t{VmAllocator<Entry>{&mm}};
    for (int i = 0; i < 20; ++i) {
        std::string s = "key" + std::to_string(i);
        ObjString* k = mkstr(mm, s);
        t.set(k, Value{static_cast<double>(i)});
    }
}

// ============================================================
// 3. set — insertion
// ============================================================

TEST_F(TableTest, SetNewKeyReturnsTrue) {
    EXPECT_TRUE(table.set(str("foo"), Value{1.0}));
}

TEST_F(TableTest, SetSecondDistinctKeyReturnsTrue) {
    table.set(str("foo"), Value{1.0});
    EXPECT_TRUE(table.set(str("bar"), Value{2.0}));
}

TEST_F(TableTest, OverwriteExistingKeyReturnsFalse) {
    ObjString* key = str("foo");
    table.set(key, Value{1.0});
    EXPECT_FALSE(table.set(key, Value{2.0}));
}

TEST_F(TableTest, OverwriteUpdatesStoredValue) {
    ObjString* key = str("foo");
    table.set(key, Value{1.0});
    table.set(key, Value{99.0});
    Value out;
    table.get(key, out);
    EXPECT_DOUBLE_EQ(as<double>(out), 99.0);
}

TEST_F(TableTest, SetNilValue) {
    ObjString* key = str("nil_key");
    table.set(key, Value{Nil{}});
    Value out;
    EXPECT_TRUE(table.get(key, out));
    EXPECT_TRUE(is<Nil>(out));
}

TEST_F(TableTest, SetBoolValue) {
    ObjString* key = str("flag");
    table.set(key, Value{true});
    Value out;
    EXPECT_TRUE(table.get(key, out));
    EXPECT_EQ(as<bool>(out), true);
}

TEST_F(TableTest, SetNumberValue) {
    ObjString* key = str("num");
    table.set(key, Value{3.14});
    Value out;
    EXPECT_TRUE(table.get(key, out));
    EXPECT_DOUBLE_EQ(as<double>(out), 3.14);
}

TEST_F(TableTest, SetObjPtrValue) {
    ObjString* key = str("objkey");
    ObjString* valStr = str("objval");
    table.set(key, Value{static_cast<Obj*>(valStr)});
    Value out;
    EXPECT_TRUE(table.get(key, out));
    EXPECT_EQ(as<Obj*>(out), static_cast<Obj*>(valStr));
}

// ============================================================
// 4. get — lookup
// ============================================================

TEST_F(TableTest, GetFromEmptyReturnsFalse) {
    Value out;
    EXPECT_FALSE(table.get(str("missing"), out));
}

TEST_F(TableTest, GetMissingKeyReturnsFalse) {
    table.set(str("foo"), Value{1.0});
    Value out;
    EXPECT_FALSE(table.get(str("bar"), out));
}

TEST_F(TableTest, GetExistingKeyReturnsTrue) {
    ObjString* key = str("key");
    table.set(key, Value{42.0});
    Value out;
    EXPECT_TRUE(table.get(key, out));
    EXPECT_DOUBLE_EQ(as<double>(out), 42.0);
}

TEST_F(TableTest, GetAfterOverwriteReturnsNewValue) {
    ObjString* key = str("key");
    table.set(key, Value{1.0});
    table.set(key, Value{2.0});
    Value out;
    table.get(key, out);
    EXPECT_DOUBLE_EQ(as<double>(out), 2.0);
}

TEST_F(TableTest, GetOutputParamUnchangedOnMiss) {
    Value out = Value{99.0};
    table.get(str("missing"), out);
    EXPECT_DOUBLE_EQ(as<double>(out), 99.0);
}

// ============================================================
// 5. del — observable removal
// ============================================================

TEST_F(TableTest, DeleteFromEmptyReturnsFalse) {
    EXPECT_FALSE(table.del(str("missing")));
}

TEST_F(TableTest, DeleteMissingKeyReturnsFalse) {
    table.set(str("foo"), Value{1.0});
    EXPECT_FALSE(table.del(str("bar")));
}

TEST_F(TableTest, DeleteExistingKeyReturnsTrue) {
    ObjString* key = str("foo");
    table.set(key, Value{1.0});
    EXPECT_TRUE(table.del(key));
}

TEST_F(TableTest, DeletedKeyIsNoLongerFound) {
    ObjString* key = str("foo");
    table.set(key, Value{1.0});
    table.del(key);
    Value out;
    EXPECT_FALSE(table.get(key, out));
}

TEST_F(TableTest, DeleteDoesNotOrphanCollidingKey) {
    auto [a, b] = collidingPair();
    table.set(a, Value{1.0});
    table.set(b, Value{2.0});
    table.del(a);
    Value out;
    EXPECT_TRUE(table.get(b, out));
    EXPECT_DOUBLE_EQ(as<double>(out), 2.0);
}

TEST_F(TableTest, DeleteThenReinsertSameKey) {
    ObjString* key = str("foo");
    table.set(key, Value{1.0});
    table.del(key);
    EXPECT_TRUE(table.set(key, Value{3.0}));
    Value out;
    EXPECT_TRUE(table.get(key, out));
    EXPECT_DOUBLE_EQ(as<double>(out), 3.0);
}

TEST_F(TableTest, DeleteSeveralFromCollisionChainRemainingStillFound) {
    auto keys = collidingN(3);
    for (size_t i = 0; i < keys.size(); ++i) {
        table.set(keys[i], Value{static_cast<double>(i)});
    }
    table.del(keys[0]);
    table.del(keys[1]);
    Value out;
    EXPECT_TRUE(table.get(keys[2], out));
    EXPECT_DOUBLE_EQ(as<double>(out), 2.0);
}

// ============================================================
// 6. Probing / collision correctness
// ============================================================

TEST_F(TableTest, TwoCollidingKeysBothFindable) {
    auto [a, b] = collidingPair();
    table.set(a, Value{10.0});
    table.set(b, Value{20.0});
    Value va, vb;
    EXPECT_TRUE(table.get(a, va));
    EXPECT_TRUE(table.get(b, vb));
    EXPECT_DOUBLE_EQ(as<double>(va), 10.0);
    EXPECT_DOUBLE_EQ(as<double>(vb), 20.0);
}

TEST_F(TableTest, ThreeCollidingKeysAllFindable) {
    auto keys = collidingN(3);
    for (size_t i = 0; i < keys.size(); ++i) {
        table.set(keys[i], Value{static_cast<double>(i)});
    }
    for (size_t i = 0; i < keys.size(); ++i) {
        Value out;
        EXPECT_TRUE(table.get(keys[i], out)) << "key[" << i << "] missing";
        EXPECT_DOUBLE_EQ(as<double>(out), static_cast<double>(i));
    }
}

TEST_F(TableTest, MixedCollidingAndNonCollidingKeys) {
    auto [a, b] = collidingPair();
    ObjString* c = str("unique_xyz_key");
    table.set(a, Value{10.0});
    table.set(b, Value{20.0});
    table.set(c, Value{30.0});
    Value va, vb, vc;
    EXPECT_TRUE(table.get(a, va));
    EXPECT_DOUBLE_EQ(as<double>(va), 10.0);
    EXPECT_TRUE(table.get(b, vb));
    EXPECT_DOUBLE_EQ(as<double>(vb), 20.0);
    EXPECT_TRUE(table.get(c, vc));
    EXPECT_DOUBLE_EQ(as<double>(vc), 30.0);
}

TEST_F(TableTest, StressManyInsertsAllRetrievable) {
    const int N = 200;
    std::vector<ObjString*> keys;
    for (int i = 0; i < N; ++i) {
        keys.push_back(str("stress" + std::to_string(i)));
        table.set(keys.back(), Value{static_cast<double>(i)});
    }
    for (int i = 0; i < N; ++i) {
        Value out;
        EXPECT_TRUE(table.get(keys[i], out)) << "stress" << i << " missing";
        EXPECT_DOUBLE_EQ(as<double>(out), static_cast<double>(i));
    }
}

// ============================================================
// 7. addAll
// ============================================================

TEST_F(TableTest, AddAllEmptySourceLeavesDestUnchanged) {
    Table src{VmAllocator<Entry>{&mm}};
    table.addAll(src);
    Value out;
    EXPECT_FALSE(table.get(str("any"), out));
}

TEST_F(TableTest, AddAllCopiesEntriesToEmptyDest) {
    MemoryManager srcMm;
    Table src{VmAllocator<Entry>{&srcMm}};
    ObjString* k1 = mkstr(srcMm, "alpha");
    ObjString* k2 = mkstr(srcMm, "beta");
    src.set(k1, Value{1.0});
    src.set(k2, Value{2.0});

    table.addAll(src);

    Value v1, v2;
    EXPECT_TRUE(table.get(k1, v1));
    EXPECT_DOUBLE_EQ(as<double>(v1), 1.0);
    EXPECT_TRUE(table.get(k2, v2));
    EXPECT_DOUBLE_EQ(as<double>(v2), 2.0);
}

TEST_F(TableTest, AddAllNoOverlapUnionInDest) {
    MemoryManager srcMm;
    Table src{VmAllocator<Entry>{&srcMm}};

    ObjString* destKey = str("dest_only");
    table.set(destKey, Value{9.0});

    ObjString* srcKey = mkstr(srcMm, "src_only");
    src.set(srcKey, Value{7.0});

    table.addAll(src);

    Value vd, vs;
    EXPECT_TRUE(table.get(destKey, vd));
    EXPECT_DOUBLE_EQ(as<double>(vd), 9.0);
    EXPECT_TRUE(table.get(srcKey, vs));
    EXPECT_DOUBLE_EQ(as<double>(vs), 7.0);
}

TEST_F(TableTest, AddAllOverlappingKeysTakesSourceValue) {
    Table src{VmAllocator<Entry>{&mm}};
    ObjString* sharedKey = str("shared");
    table.set(sharedKey, Value{1.0});
    src.set(sharedKey, Value{99.0});

    table.addAll(src);

    Value out;
    table.get(sharedKey, out);
    EXPECT_DOUBLE_EQ(as<double>(out), 99.0);
}

TEST_F(TableTest, AddAllDoesNotMutateSource) {
    MemoryManager srcMm;
    Table src{VmAllocator<Entry>{&srcMm}};
    ObjString* k = mkstr(srcMm, "orig");
    src.set(k, Value{5.0});

    table.addAll(src);

    Value out;
    EXPECT_TRUE(src.get(k, out));
    EXPECT_DOUBLE_EQ(as<double>(out), 5.0);
}

// ============================================================
// 8. findString — raw character lookup
// ============================================================

TEST_F(TableTest, FindStringInEmptyTableReturnsNull) {
    uint32_t h = fakeHash("hello", 5);
    EXPECT_EQ(table.findString("hello", 5, h), nullptr);
}

TEST_F(TableTest, FindStringAbsentReturnsNull) {
    ObjString* k = str("present");
    table.set(k, Value{Nil{}});
    uint32_t h = fakeHash("absent", 6);
    EXPECT_EQ(table.findString("absent", 6, h), nullptr);
}

TEST_F(TableTest, FindStringPresentReturnsPointer) {
    ObjString* k = str("hello");
    table.set(k, Value{Nil{}});
    uint32_t h = fakeHash("hello", 5);
    EXPECT_EQ(table.findString("hello", 5, h), k);
}

TEST_F(TableTest, FindStringHashCollisionDifferentContentReturnsNull) {
    auto [a, b] = collidingPair();
    table.set(a, Value{Nil{}});
    EXPECT_EQ(table.findString(b->chars.c_str(),
                               static_cast<int>(b->chars.size()), b->hash),
              nullptr);
}

TEST_F(TableTest, FindStringByRawCharsWithoutObjStringWrapper) {
    ObjString* k = str("lookup_me");
    table.set(k, Value{Nil{}});
    const char* raw = "lookup_me";
    int len = static_cast<int>(k->chars.size());
    uint32_t h = fakeHash(raw, len);
    EXPECT_EQ(table.findString(raw, len, h), k);
}

// ============================================================
// 9. String interning (using Table as intern table directly)
// ============================================================

class StringInternTest : public ::testing::Test {
  protected:
    MemoryManager allocator_;
    Table internTable{VmAllocator<Entry>{&allocator_}};

    ObjString* internString(const std::string& s) {
        uint32_t h = fakeHash(s.c_str(), static_cast<int>(s.size()));
        ObjString* found =
            internTable.findString(s.c_str(), static_cast<int>(s.size()), h);
        if (found)
            return found;
        ObjString* obj = mkstr(allocator_, s);
        internTable.set(obj, Value{Nil{}});
        return obj;
    }
};

TEST_F(StringInternTest, SameContentReturnsSamePointer) {
    ObjString* a = internString("hello");
    ObjString* b = internString("hello");
    EXPECT_EQ(a, b);
}

TEST_F(StringInternTest, DifferentContentReturnsDifferentPointers) {
    ObjString* a = internString("hello");
    ObjString* b = internString("world");
    EXPECT_NE(a, b);
}

TEST_F(StringInternTest, EmptyStringInternedConsistently) {
    ObjString* a = internString("");
    ObjString* b = internString("");
    EXPECT_EQ(a, b);
}

TEST_F(StringInternTest, InternedPointerEqualityHolds) {
    ObjString* a = internString("test");
    ObjString* b = internString("test");
    EXPECT_EQ(a, b);
    ObjString* c = internString("other");
    EXPECT_NE(a, c);
}

TEST_F(StringInternTest, ManyStringsAllInternable) {
    const int N = 100;
    std::vector<ObjString*> ptrs;
    for (int i = 0; i < N; ++i) {
        ptrs.push_back(internString("str" + std::to_string(i)));
    }
    for (int i = 0; i < N; ++i) {
        ObjString* p = internString("str" + std::to_string(i));
        EXPECT_EQ(p, ptrs[i]) << "Mismatch at i=" << i;
    }
}

TEST_F(StringInternTest, SingleCharStringsAllInternable) {
    std::vector<ObjString*> ptrs;
    for (char c = 'a'; c <= 'z'; ++c) {
        ptrs.push_back(internString(std::string(1, c)));
    }
    for (char c = 'a'; c <= 'z'; ++c) {
        ObjString* p = internString(std::string(1, c));
        EXPECT_EQ(p, ptrs[c - 'a']) << "Mismatch for '" << c << "'";
    }
}

// ============================================================
// The capacity follows the keys that the table holds now
// ============================================================

// The live strings here have their real hash, so the table spreads them.
static ObjString* rootedString(MemoryManager& mm, const std::string& s) {
    ObjString* obj = mm.makeString(s);
    mm.pushTempRoot(obj);
    return obj;
}

// A window of 500 keys that moves: each new key removes the oldest one. The
// live count stays at 500, so the table is never sparse. A rehash that takes
// its capacity from the live count compacts the tombstones; a rehash that
// doubles makes the capacity follow every key that was ever inserted.
TEST(TableCapacityTest, AMovingWindowOfKeysKeepsTheCapacityBounded) {
    MemoryManager mm;
    Table t{VmAllocator<Entry>{&mm}};
    std::deque<ObjString*> window;
    int largest = 0;
    for (int i = 0; i < 20000; ++i) {
        ObjString* k = rootedString(mm, "w" + std::to_string(i));
        t.set(k, Value{1.0});
        window.push_back(k);
        if (window.size() > 500) {
            ASSERT_TRUE(t.del(window.front()));
            window.pop_front();
        }
        largest = std::max(largest, t.capacity());
    }
    // 501 live keys at most, and 2048 buckets hold twice that count within
    // the load limit.
    EXPECT_LE(largest, 2048);
    for (ObjString* k : window) {
        Value out;
        EXPECT_TRUE(t.get(k, out));
    }
}

// Table::del never allocates (the collector removes from the intern table in
// the sweep), so a table that removals left sparse shrinks at its next insert.
TEST(TableCapacityTest, ATableThatRemovalsLeftSparseShrinksAtTheNextInsert) {
    MemoryManager mm;
    Table t{VmAllocator<Entry>{&mm}};
    std::vector<ObjString*> keys;
    for (int i = 0; i < 10000; ++i) {
        keys.push_back(rootedString(mm, "k" + std::to_string(i)));
        t.set(keys.back(), Value{1.0});
    }
    for (int i = 10; i < 10000; ++i) {
        ASSERT_TRUE(t.del(keys[i]));
    }
    ASSERT_EQ(t.capacity(), 16384);
    t.set(rootedString(mm, "one more"), Value{1.0});
    EXPECT_LE(t.capacity(), 128);
    for (int i = 0; i < 10; ++i) {
        Value out;
        EXPECT_TRUE(t.get(keys[i], out));
    }
}

// 200000 Strings that die, and a collection that removes them from the
// intern table. A collection inside the loop (LOXPP_STRESS_GC, or a
// threshold) would keep the table small, so none runs there.
static void makeDeadStrings(MemoryManager& mm) {
    const bool stress = mm.pollState().stress;
    mm.pollState().stress = false;
    mm.pollState().pollAt = ~std::size_t{0};
    for (int i = 0; i < 200000; ++i) {
        mm.makeString("short" + std::to_string(i));
    }
    mm.collectGarbage();
    mm.pollState().stress = stress;
}

// After the collection, a lookup that finds a String that stays shrinks the
// intern table: a program that makes no new String must still get the
// buckets of the dead ones back. Each overload of makeString that looks up.
static void expectALookupShrinks(
    const std::function<ObjString*(MemoryManager&)>& lookUpKeep) {
    MemoryManager mm;
    ObjString* keep = rootedString(mm, "keep");
    mm.collectGarbage();
    const std::size_t base = mm.bytesAllocated;
    makeDeadStrings(mm);
    ASSERT_GT(mm.bytesAllocated, base + 64 * 1024) << "the table is small";
    EXPECT_EQ(lookUpKeep(mm), keep);
    EXPECT_LT(mm.bytesAllocated, base + 64 * 1024);
}

TEST(TableCapacityTest, ALookupByAStringViewShrinksTheInternTable) {
    expectALookupShrinks([](MemoryManager& mm) {
        return mm.makeString(std::string_view{"keep"});
    });
}

TEST(TableCapacityTest, ALookupByALoxStringShrinksTheInternTable) {
    expectALookupShrinks([](MemoryManager& mm) {
        return mm.makeString(LoxString{"keep", VmAllocator<char>{&mm}});
    });
}

// The shrink allocates, but a lookup that finds its String has never
// collected: a caller may hold an object that is not rooted across it. With
// a collection at each allocation, the lookup must still not collect.
TEST(TableCapacityTest, TheShrinkOnALookupDoesNotCollect) {
    MemoryManager mm;
    std::unique_ptr<Collector> old =
        mm.swapCollector(std::make_unique<StwCollector>(mm, mm.pollState(), 0));
    const bool stress = mm.pollState().stress;
    ObjString* keep = rootedString(mm, "keep");
    makeDeadStrings(mm);
    const std::size_t big = mm.bytesAllocated;
    mm.pollState().stress = true;
    const std::size_t collections = mm.collectionCount();
    EXPECT_EQ(mm.makeString("keep"), keep);
    EXPECT_EQ(mm.collectionCount(), collections);
    EXPECT_LT(mm.bytesAllocated, big) << "no shrink";
    mm.pollState().stress = stress;
    mm.swapCollector(std::move(old));
}
