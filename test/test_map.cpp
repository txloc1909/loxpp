// test_map.cpp — Tests for the Map type: literals, indexing, methods, GC.

#include "container_objects.h"
#include "core_hash_map.h"
#include "memory_manager.h"
#include "test_harness.h"
#include <gtest/gtest.h>

#include <memory>
#include <string>
#include <vector>

// ---------------------------------------------------------------------------
// Map literals
// ---------------------------------------------------------------------------

TEST(Map, EmptyLiteral) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {}; print m;"), InterpretResult::OK);
}

TEST(Map, EmptyStringify) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {};"), InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("m"), "{}");
}

TEST(Map, StringKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var r = m["a"];)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "1");
}

TEST(Map, NumberKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {1: \"one\"}; var r = m[1];"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "one");
}

TEST(Map, BoolKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {true: \"yes\", false: \"no\"}; var r = m[true];"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "yes");
}

TEST(Map, NilKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {nil: \"nothing\"}; var r = m[nil];"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "nothing");
}

TEST(Map, MixedKeys) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        var m = {"x": 1, 2: "two", true: 3, nil: 4};
        var a = m["x"];
        var b = m[2];
        var c = m[true];
        var d = m[nil];
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("a"), "1");
    EXPECT_EQ(h.getGlobalStr("b"), "two");
    EXPECT_EQ(h.getGlobalStr("c"), "3");
    EXPECT_EQ(h.getGlobalStr("d"), "4");
}

// ---------------------------------------------------------------------------
// Index get
// ---------------------------------------------------------------------------

TEST(Map, GetMissingKeyReturnsNil) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {}; var r = m[\"missing\"];"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "nil");
}

TEST(Map, GetAfterSet) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {}; m["k"] = 42; var r = m["k"];)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "42");
}

// ---------------------------------------------------------------------------
// Index set
// ---------------------------------------------------------------------------

TEST(Map, SetIsExpression) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {}; var r = m["k"] = 99;)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "99");
}

TEST(Map, UpdateExistingKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"k": 1}; m["k"] = 2; var r = m["k"];)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
}

TEST(Map, SetManyKeys) {
    // Force a rehash by inserting more than the initial capacity.
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        var m = {};
        var i = 0;
        while (i < 20) {
            m[i] = i * 2;
            i = i + 1;
        }
        var r0 = m[0];
        var r9 = m[9];
        var r19 = m[19];
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r0"), "0");
    EXPECT_EQ(h.getGlobalStr("r9"), "18");
    EXPECT_EQ(h.getGlobalStr("r19"), "38");
}

// ---------------------------------------------------------------------------
// len()
// ---------------------------------------------------------------------------

TEST(Map, LenEmpty) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var r = len({});"), InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "0");
}

TEST(Map, LenAfterInserts) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1, "b": 2, "c": 3}; var r = len(m);)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "3");
}

TEST(Map, LenAfterDuplicate) {
    // Inserting the same key twice must not increase len.
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"k": 1}; m["k"] = 2; var r = len(m);)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "1");
}

// ---------------------------------------------------------------------------
// has() method
// ---------------------------------------------------------------------------

TEST(Map, HasExistingKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var r = m.has("a");)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "true");
}

TEST(Map, HasMissingKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var r = m.has("b");)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "false");
}

TEST(Map, HasAfterDel) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; m.del("a"); var r = m.has("a");)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "false");
}

// ---------------------------------------------------------------------------
// del() method
// ---------------------------------------------------------------------------

TEST(Map, DelReducesLen) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1, "b": 2}; m.del("a"); var r = len(m);)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "1");
}

TEST(Map, DelMissingKeyNoError) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {}; m.del("x");)"), InterpretResult::OK);
}

TEST(Map, DelThenReinsert) {
    // Tombstone reuse: delete a key then reinsert it.
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        var m = {"k": 1};
        m.del("k");
        m["k"] = 2;
        var r = m["k"];
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
}

// ---------------------------------------------------------------------------
// in operator
// ---------------------------------------------------------------------------

TEST(Map, InExistingKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var r = "a" in m;)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "true");
}

TEST(Map, InMissingKey) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var r = "b" in m;)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "false");
}

// ---------------------------------------------------------------------------
// keys() / values() / entries()
// ---------------------------------------------------------------------------

TEST(Map, KeysLength) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1, "b": 2}; var r = len(m.keys());)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
}

TEST(Map, ValuesLength) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1, "b": 2}; var r = len(m.values());)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
}

TEST(Map, EntriesLength) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(var m = {"a": 1, "b": 2}; var r = len(m.entries());)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
}

TEST(Map, EntriesPairStructure) {
    VMTestHarness h;
    // Single entry — the pair must be a 2-element list [key, value].
    ASSERT_EQ(h.run(R"(
        var m = {"x": 99};
        var es = m.entries();
        var pair = es[0];
        var k = pair[0];
        var v = pair[1];
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("k"), "x");
    EXPECT_EQ(h.getGlobalStr("v"), "99");
}

// ---------------------------------------------------------------------------
// Error cases
// ---------------------------------------------------------------------------

TEST(Map, NaNKeyRejectedOnLiteral) {
    VMTestHarness h;
    // 0/0 == NaN; BUILD_MAP must reject it.
    ASSERT_EQ(h.run("var m = {0/0: 1};"), InterpretResult::RUNTIME_ERROR);
}

TEST(Map, NaNKeyRejectedOnSet) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {}; m[0/0] = 1;"), InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ObjectKeyRejected) {
    VMTestHarness h;
    ASSERT_EQ(h.run("var m = {}; m[[1,2,3]] = 1;"),
              InterpretResult::RUNTIME_ERROR);
}

// ---------------------------------------------------------------------------
// for-in iteration
// ---------------------------------------------------------------------------

TEST(Map, ForInEmpty) {
    VMTestHarness h;
    // No iterations for an empty map.
    ASSERT_EQ(h.run(R"(
        var count = 0;
        for (var k in {}) {
            count = count + 1;
        }
        var r = count;
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "0");
}

TEST(Map, ForInCollectsAllKeys) {
    VMTestHarness h;
    // Sum all numeric keys to verify every key is visited exactly once.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b", 3: "c"};
        var sum = 0;
        for (var k in m) {
            sum = sum + k;
        }
        var r = sum;
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "6");
}

TEST(Map, ForInInsertErrors) {
    VMTestHarness h;
    // Single entry: the insert lands on the last iteration, so the error
    // must fire on the post-body version check, not only before binding.
    // Message text is proven by the for_in_map_size_changed fault-table row.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a"};
        for (var k in m) {
            m[2] = "b";
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInDeleteErrors) {
    VMTestHarness h;
    // Message text is proven by the for_in_map_size_changed fault-table row.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        for (var k in m) {
            m.del(k);
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInErasePlusInsertErrors) {
    VMTestHarness h;
    // An erase plus an insert in one body restores the net size, so a size
    // check would miss it. The version check must still fire.
    // Message text is proven by the for_in_map_size_changed fault-table row.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        for (var k in m) {
            m.del(k);
            m[99] = "z";
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInErasePlusInsertOnLastIterationErrors) {
    VMTestHarness h;
    // Single entry: the net-zero pair lands on the last iteration, so the
    // error must fire on the post-body version check.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a"};
        for (var k in m) {
            m.del(1);
            m[2] = "b";
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInDelMissingOk) {
    VMTestHarness h;
    // Deleting a key that is not present changes nothing structural.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        var count = 0;
        for (var k in m) {
            m.del(999);
            count = count + 1;
        }
        var r = count;
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
}

TEST(Map, ForInInsertPastGrowErrors) {
    VMTestHarness h;
    // Twelve entries fill a capacity-16 table to its 0.75 load limit, so
    // the in-loop insert rehashes under the live cursor. The version check
    // must still fire instead of visiting moved buckets.
    ASSERT_EQ(h.run(R"(
        var m = {};
        var i = 0;
        while (i < 12) { m[i] = i; i = i + 1; }
        for (var k in m) {
            m[100 + k] = k;
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInContinueAfterMutationErrors) {
    VMTestHarness h;
    // Continue returns to the iterator step, which must report the change.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        for (var k in m) {
            m[3] = "c";
            continue;
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInReturnAfterMutationOk) {
    VMTestHarness h;
    // Return leaves the loop without another iterator step, so no error.
    ASSERT_EQ(h.run(R"(
        fun f() {
            var m = {1: "a", 2: "b"};
            for (var k in m) {
                m[3] = "c";
                return "left";
            }
            return "fell-off";
        }
        var r = f();
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "left");
}

TEST(Map, ForInThrowAfterMutationOk) {
    VMTestHarness h;
    // Throw unwinds without another iterator step: the catch sees the
    // thrown value, not the size fault.
    ASSERT_EQ(h.run(R"(
        var caught = "";
        try {
            var m = {1: "a", 2: "b"};
            for (var k in m) {
                m[3] = "c";
                throw "x";
            }
        } catch (e) {
            caught = e;
        }
        var r = caught;
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "x");
}

TEST(Map, ForInNestedInnerMutationErrors) {
    VMTestHarness h;
    // The inner insert changes the version the outer iterator recorded.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        for (var a in m) {
            for (var b in m) {
                m[3] = "c";
            }
        }
    )"),
              InterpretResult::RUNTIME_ERROR);
}

TEST(Map, ForInUpdateExistingKeyOk) {
    VMTestHarness h;
    // Writing a value to a key that already exists changes nothing
    // structural.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        for (var k in m) {
            m[k] = "z";
        }
        var r = len(m);
        var v = m[1];
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "2");
    EXPECT_EQ(h.getGlobalStr("v"), "z");
}

TEST(Map, ForInBreakAfterMutationOk) {
    VMTestHarness h;
    // Break leaves the loop without another iterator step, so no error.
    ASSERT_EQ(h.run(R"(
        var m = {1: "a", 2: "b"};
        var seen = 0;
        for (var k in m) {
            seen = seen + 1;
            m[99] = "z";
            break;
        }
        var r = seen;
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "1");
}

// ---------------------------------------------------------------------------
// Bound native method calls (regression test for issue #139)
// ---------------------------------------------------------------------------

TEST(Map, BoundNativeMethodKeys) {
    VMTestHarness h;
    // Store a map method value and call it later (GET_PROPERTY binding).
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var k = m.keys; var r = k();)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "[a]");
}

TEST(Map, BoundNativeMethodValues) {
    VMTestHarness h;
    // Store a map method value and call it later (GET_PROPERTY binding).
    ASSERT_EQ(
        h.run(R"(var m = {"a": 1, "b": 2}; var v = m.values; var r = v();)"),
        InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "[1, 2]");
}

TEST(Map, BoundNativeMethodHas) {
    VMTestHarness h;
    // Store a map method value and call it later with arguments.
    ASSERT_EQ(h.run(R"(var m = {"a": 1}; var h = m.has; var r = h("a");)"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "true");
}

TEST(Map, BoundNativeMethodInstanceField) {
    VMTestHarness h;
    // Store a map method value in an instance field and call it.
    ASSERT_EQ(h.run(R"(
        class C { }
        var c = C();
        var m = {"x": 99};
        c.f = m.keys;
        var r = c.f();
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "[x]");
}

TEST(Map, BoundNativeMethodArgumentPassing) {
    VMTestHarness h;
    // Pass a map method value as a function argument and call it.
    ASSERT_EQ(h.run(R"(
        fun g(x) { return x(); }
        var m = {"y": 42};
        var r = g(m.keys);
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("r"), "[y]");
}

// ---------------------------------------------------------------------------
// Capacity: the buckets follow the keys that the Map holds now
// ---------------------------------------------------------------------------

static int globalMapCapacity(const VMTestHarness& h, const std::string& name) {
    std::optional<Value> v = h.getGlobal(name);
    if (!v || !isMap(*v)) {
        return -1;
    }
    return asObjMap(as<Obj*>(*v))->entries().capacity();
}

// 10000 keys need 16384 buckets. The del of the VM (mapDelHashed) shrinks the
// Map when most keys go, also when no insert follows.
TEST(MapCapacity, ADelOfTheVmShrinksAMapWhenMostKeysGo) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        var m = {};
        var i = 0;
        while (i < 10000) { m[i] = i; i = i + 1; }
        i = 10;
        while (i < 10000) { m.del(i); i = i + 1; }
        var n = len(m);
        var sum = 0;
        i = 0;
        while (i < 10) { sum = sum + m[i]; i = i + 1; }
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("n"), "10");
    EXPECT_EQ(h.getGlobalStr("sum"), "45");
    EXPECT_LE(globalMapCapacity(h, "m"), 128);
}

// Rounds of new keys that all go again, as a server that sees a new set of
// channels each round. The capacity follows one round, not all of them.
TEST(MapCapacity, RoundsOfNewKeysKeepTheCapacityOfOneRound) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        var m = {};
        var next = 0;
        var round = 0;
        while (round < 10) {
            var i = 0;
            while (i < 1000) { m["k" + str(next + i)] = true; i = i + 1; }
            if (round < 9) {
                i = 0;
                while (i < 1000) { m.del("k" + str(next + i)); i = i + 1; }
            }
            next = next + 1000;
            round = round + 1;
        }
        var n = len(m);
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("n"), "1000");
    EXPECT_LE(globalMapCapacity(h, "m"), 2048);
}

// The scalar path (mapDel), which the natives use, shrinks the Map too.
TEST(MapCapacity, MapDelShrinksAMapWhenMostKeysGo) {
    MemoryManager mm;
    auto* map = mm.create<ObjMap>(nullptr, VmAllocator<MapEntry>{&mm});
    mm.pushTempRoot(map);
    for (int i = 0; i < 10000; ++i) {
        map->mapSet(Value{static_cast<double>(i)}, Value{1.0});
    }
    ASSERT_EQ(map->entries().capacity(), 16384);
    for (int i = 10; i < 10000; ++i) {
        ASSERT_TRUE(map->mapDel(Value{static_cast<double>(i)}));
    }
    EXPECT_EQ(map->entries().count(), 10);
    EXPECT_LE(map->entries().capacity(), 128);
    for (int i = 0; i < 10; ++i) {
        Value out;
        EXPECT_TRUE(map->mapGet(Value{static_cast<double>(i)}, out));
    }
    mm.popTempRoot();
}

// ---------------------------------------------------------------------------
// A print of a Map whose key's __str__ changes that Map
// ---------------------------------------------------------------------------

// The keys that the print renders. A String key renders as its text, so each
// name is followed by ":" in the output.
static int countRendered(const std::string& out, const std::string& name) {
    int n = 0;
    const std::string needle = name + ":";
    for (std::size_t at = out.find(needle); at != std::string::npos;
         at = out.find(needle, at + 1)) {
        if (at == 0 || out[at - 1] == ' ' || out[at - 1] == '{') {
            ++n;
        }
    }
    return n;
}

// A key whose __str__ removes 1000 keys of the Map that is printed, and in
// the second set of Maps then inserts one key. Each key that stays must
// render once. A shrink during the walk, at the removal or at the insert
// that follows it, would move the keys that the walk had not reached, and
// they would not render (or render twice). Whether a shrink loses a key
// depends on the bucket of K, so each set has eight Maps that put K at other
// buckets.
TEST(MapPrint, AStrThatRemovesKeysOfThePrintedMapRendersEachKeyThatStays) {
    const long long hashes[] = {7, 1234567, -99, 42, 100003, 31337, 5, 271828};
    std::string prints;
    std::vector<std::string> names;
    for (const char* add : {"false", "true"}) {
        for (long long hk : hashes) {
            names.push_back("s" + std::to_string(names.size()));
            prints += "var " + names.back() + " = str(build(" +
                      std::to_string(hk) + ", " + add + "));\n";
        }
    }
    VMTestHarness h;
    ASSERT_EQ(h.run(std::string(R"(
        class K {
            init(h, add) { this.h = h; this.add = add; this.m = nil; }
            __hash__() { return this.h; }
            __eq__(other) { return false; }
            __str__() {
                var i = 0;
                while (i < 1000) { this.m.del("gone" + str(i)); i = i + 1; }
                if (this.add) { this.m["added"] = 1; }
                return "K";
            }
        }
        fun build(h, add) {
            var m = {};
            var k = K(h, add);
            k.m = m;
            var i = 0;
            while (i < 1000) { m["gone" + str(i)] = i; i = i + 1; }
            i = 0;
            while (i < 50) { m["keep" + str(i)] = i; i = i + 1; }
            m[k] = "v";
            return m;
        }
    )") + prints),
              InterpretResult::OK);
    for (const std::string& name : names) {
        const std::string out = h.getGlobalStr(name);
        EXPECT_EQ(countRendered(out, "K"), 1) << name;
        for (int i = 0; i < 50; ++i) {
            EXPECT_EQ(countRendered(out, "keep" + std::to_string(i)), 1)
                << name << " keep" << i;
        }
    }
}

// A key whose __str__ inserts keys until the Map grows. The walk must not
// read the buckets that the growth freed (an ASan build reports it). The
// growth can move K to a bucket after the walk position, so the walk can
// meet K again; its second __str__ inserts no new key, so no third.
TEST(MapPrint, AStrThatGrowsThePrintedMapReadsNoFreedBucket) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        class K {
            init() { this.m = nil; }
            __hash__() { return 3; }
            __eq__(other) { return false; }
            __str__() {
                var i = 0;
                while (i < 3000) { this.m["new" + str(i)] = i; i = i + 1; }
                return "K";
            }
        }
        var m = {};
        var k = K();
        k.m = m;
        var i = 0;
        while (i < 20) { m["old" + str(i)] = i; i = i + 1; }
        m[k] = "v";
        var s = str(m);
        var n = len(m);
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("n"), "3021");
    const int rendered = countRendered(h.getGlobalStr("s"), "K");
    EXPECT_GE(rendered, 1);
    EXPECT_LE(rendered, 2);
}

// ---------------------------------------------------------------------------
// Bucket spread: a map takes the bucket from the low bits of the hash and
// probes linearly, so a key set whose low hash bits do not vary costs O(n)
// probes per insert (issue #1287). Each case counts the key comparisons of
// the probes and requires a few per key.
// ---------------------------------------------------------------------------

namespace {

constexpr long kComparisonsPerKey = 8;

// Inserts each key into a CoreHashMap with its hashValue() bucket hash, and
// returns the key comparisons that the probes made.
long probeComparisons(const std::vector<Value>& keys) {
    CoreHashMap<MapEntry, MapPolicy, std::allocator<MapEntry>> map{
        std::allocator<MapEntry>{}};
    long comparisons = 0;
    for (const Value& key : keys) {
        map.set(MapEntry{key, Value{Nil{}}, hashValue(key), MapSlot::OCCUPIED},
                [&](const MapEntry& slot) {
                    ++comparisons;
                    return slot.key == key;
                });
    }
    EXPECT_EQ(map.count(), static_cast<int>(keys.size()));
    return comparisons;
}

} // namespace

// A whole-number double below 2^21 has a zero low word.
TEST(MapBucketSpread, WholeNumberKeys) {
    std::vector<Value> keys;
    for (int i = 0; i < 65536; ++i) {
        keys.emplace_back(static_cast<Number>(i));
    }
    EXPECT_LT(probeComparisons(keys),
              kComparisonsPerKey * static_cast<long>(keys.size()));
}

// An Int at a stride of 2^21 has 21 zero low bits.
TEST(MapBucketSpread, IntKeysAtAPowerOfTwoStride) {
    std::vector<Value> keys;
    for (Int i = 0; i < 4096; ++i) {
        keys.push_back(inlineIntValue(i << 21));
    }
    EXPECT_LT(probeComparisons(keys),
              kComparisonsPerKey * static_cast<long>(keys.size()));
}

// Runtime::hashMapKey folds a __hash__ result to the bucket hash. __eq__ runs
// once for each occupied bucket that a probe visits, so it counts them.
TEST(MapBucketSpread, HashMethodWholeNumberResults) {
    VMTestHarness h;
    ASSERT_EQ(h.run(R"(
        var comparisons = 0;
        class K {
            init(n) { this.n = n; }
            __hash__() { return this.n; }
            __eq__(other) {
                comparisons = comparisons + 1;
                return this.n == other.n;
            }
        }
        var m = {};
        var i = 0;
        while (i < 4096) { m[K(i)] = i; i = i + 1; }
        var size = len(m);
        var spread = comparisons < 8 * 4096;
    )"),
              InterpretResult::OK);
    EXPECT_EQ(h.getGlobalStr("size"), "4096");
    EXPECT_EQ(h.getGlobalStr("spread"), "true");
}
