# Translation probes

Small Lox++ programs, each chosen so that its *bytecode* isolates one
translation problem for the JVM/QBE backends. They are the empirical ground for
`docs/reference/bytecode-translation-problems.md` — read that document alongside these.

The `Vn_*` probes are **verification** programs: their runtime *output* (not
just their bytecode) settles a semantic question the disassembly alone leaves
open — chiefly whether `CLOSE_UPVALUE` can be treated as a no-op (it cannot).

## Regenerating the bytecode

The stock build hides disassembly. Build a debug-print binary (clang required —
GCC rejects the parser's designated initializers):

```bash
clang++ -std=c++20 -O0 -Wno-c99-designator -Isrc \
  -DLOXPP_DEBUG_PRINT_CODE \
  src/*.cpp src/stdlib/*.cpp -o /tmp/loxpp-dis
```

(or `cmake -DLOXPP_DEBUG_PRINT_CODE=ON` for the same effect). Then:

```bash
/tmp/loxpp-dis test/translation-probes/01_assign_local.lox
```

Each probe prints the disassembly of every compiled chunk, followed by the
program's runtime output. Slot 0 of every chunk is the callee/receiver, so the
first *user* local is slot 1.

## Index

The `Problem(s)` column maps each probe to the problem IDs in
`../../docs/reference/bytecode-translation-problems.md`; see the verdict table below for whether
each has an off-the-shelf solution.

| Probe | Isolates | Problem(s) |
|---|---|---|
| `01_assign_local` | locals live on the operand stack; scope-exit `POP`; `SET_LOCAL` peeks | P1, P2 |
| `02_if_else` | `JUMP_IF_FALSE` peeks; branch `POP` discards the condition | P2, P3 |
| `03_and_or` | short-circuit value-carrying merge (needs `dup`) | P2, P3 |
| `04_while` / `05_for` | loop CFG from byte offsets; `for` desugaring has two back-edges | P3 |
| `06_shared_upvalue` | two closures capture one local → one shared cell | P4 |
| `08_call` | calling convention: stack args vs `Object[]`, slot 0 = callee | P5 |
| `09_class` | `this` = slot 0; `init` returns `this`; `SET_PROPERTY`/`DEFINE_METHOD` leave a value | P2, P5, P6 |
| `10_super` | `super` is compiled as an upvalue capture of the superclass | P4 |
| `11_for_in` | iterator + loop var are stack locals; `ITER_*` consume a loaded copy | P1, P8 |
| `12_list_map_index` | aggregate construction impedance; `SET_INDEX` leaves a value | P2, P7 |
| `13_enum_match` | `GET_TAG` (double) → `JUMP_TABLE` (int switch); default = `MATCH_ERROR` | P8 |
| `14_enum_payload` | enum payload read via `GET_INDEX`; `CALL` on an enum ctor | P6, P8 |
| `15_nested_arith` | operand-stack high-water mark (CIL `.maxstack`) | P1 |
| `16_slice_in` | `SLICE`/`IN` arg order and arity | P8 |
| `17_super_value` | `GET_SUPER` reads a super method as a value, not a call | P4 |
| `18_peek_of_named_local` | a `SET_LOCAL` peek reads a value the abstract-stack analysis already folded into a named local, not a stack temp | P1, P2 |
| `19_peek_of_named_local_global` | same fact through `SET_GLOBAL`, inside a block scope | P1, P2 |
| `20_float_imprecise_constant` | a number constant a 32-bit float cannot hold exactly | P2 |
| `21_exponent_constant` | a number constant whose exponent text has no decimal point (jasmin rejects it) | P2 |
| `22_and_or_assignment_statement` | an `and`/`or` right side ends in an assignment; the merge `POP` is also a CFG block leader | P2, P3 |
| `23_and_or_local_initializer` | `JUMP_IF_FALSE` on a condition the abstract-stack analysis already folded into a named local, not a stack temp | P2, P3 |
| `24_call_before_closure` | a global function called before its own `fun` declaration has run: late-bound globals must fail, not silently succeed | P5 |
| `25_seq_map_string_coverage` | `IS_SEQ` via a discarded `match` sequence pattern (list, string, map subject), `SLICE` on a List, `in` on a String and a Map, iteration over a String and a Map, `BUILD_MAP` with 3 pairs | P7, P8 |
| `26_enum_match_dispatch_and_error` | dense enum `match` dispatches to the correct arm; every arm's guard false raises a real, reachable `MATCH_ERROR` through the sparse compare-and-branch form | P8 |
| `27_jump_table_default_cross_enum` | the literal `JUMP_TABLE` "out of range" default, reached with a table-eligible match's subject from a DIFFERENT enum than its arms | P8 |
| `28_folded_match_operand_family` | `normalizeFoldedOperands`'s own required coverage: the nine folded-operand shapes (`BUILD_LIST`, `BUILD_MAP`, `CALL`, `GET_PROPERTY`, `INVOKE`, `SET_PROPERTY`, `SET_INDEX`, `SLICE`, `IN`, each with a folded operand) plus one nested match subject; `RETURN` of a folded match is covered separately by `105_return_folded_match` | P8 |
| `29_os_access` | the OS/world access natives (`args`, `env`, `exists`, `is_dir`, `is_file`, `stat`, `mkdir`, `sleep`) must run byte-identically on every backend — the JVM runtime registers them too (`LoxRuntime`), and this probe guards against a future drift | none (parity gate) |
| `30_bool_compare_and_string_literal` | every comparison spelling (`==`, `!=`, `>`, `>=`, `<`, `<=`, each lowering to EQUAL/GREATER/LESS optionally paired with NOT), a standalone `!`, `%`, the `true`/`false`/`nil` literals printed as values in their own right, and a string constant with a quote, a backslash, and a tab | P2 |
| `31_deep_recursion` | native's own frame-count ceiling (`src/vm.h` `FRAMES_MAX`), reached through ordinary self-recursive `CALL`s; the JVM backend now mirrors the same ceiling (issue #268), so it must fail identically here too | P5, P6 |
| `53_deep_recursion_boundary` | the success side of the boundary `31_deep_recursion` pins the failure side of: 1022 nested calls is the deepest depth every backend still accepts, except the bootstrap interpreter, which may support a lower depth (spec/04-semantics.md, call depth exception) | P5, P6 |
| `57_stack_overflow_catchable` | unbounded recursion overflows `LoxClosure`'s own frame-count ceiling; a live `try`/`catch` must catch a real `Error` value with kind `StackOverflowError`, matching native (spec/04-semantics.md) — promoted into this directory (issue #322) | P6 |
| `58_stack_overflow_reentrant_fatal` | a second `StackOverflowError` raised by a deferred call while the first is still unwinding is fatal, not delivered to any `catchBlock` (spec/04-semantics.md line 1120) — promoted into this directory (issue #322), companion to `57_stack_overflow_catchable` | P5, P6 |
| `catch_overflow` | `LoxClosure`'s frame-count ceiling delivers a catchable `StackOverflowError`, matching native's kind, message, and post-catch continuation — promoted from jvm-only (issue #445) | P5, P6 |
| `defer_overflow_during_unwind` | a `StackOverflowError` raised by a deferred call while another one is still unwinding is fatal on every backend, not delivered to any `catchBlock` (`spec/04-semantics.md` line 1120) — promoted from jvm-only (issue #322) | P5, P6 |
| `jvm-only/defer_replaces_overflow` | a deferred call's own throw, uncaught within it, replaces a `StackOverflowError` still unwinding (`spec/04-semantics.md` defer Statement step 5); the unwind guard must still clear so a later, unrelated overflow is caught — JVM-only, see the note below the table | P5, P6 |
| `defer_overflow_kind_spoof` | a plain instance whose `kind` field spoofs `"StackOverflowError"`, thrown and caught entirely inside a deferred call, must not clear the unwind guard early while a real `StackOverflowError` is still unwinding — promoted from jvm-only (issue #322) | P5, P6 |
| `defer_throw_on_normal_return_during_unwind` | a deferred call's throw on a normal return (no fault propagating out of the deferring frame) must not be handed the unwind guard's identity, even while an unrelated `StackOverflowError` unwinds elsewhere — promoted from jvm-only (issue #322) | P5, P6 |
| `defer_replaces_unrelated_fault_during_unwind` | a deferred call's throw that replaces a different, unrelated fault must not be handed the unwind guard's identity while an unrelated `StackOverflowError` unwinds elsewhere — promoted from jvm-only (issue #322) | P5, P6 |
| `32_string_nul` | a string literal holding an embedded NUL byte (`\0`): `print` must write every byte, including the text after the NUL, on every backend, the bootstrap included (issue #129, issue #634); CI names it in the bootstrap differential step "NUL probes" and in the JVM and QBE bootstrap-wrapper gates (issue #654) | none (parity gate) |
| `33_class_pattern_match_error` | a `match` whose arms are all class patterns raises a real, reachable `MATCH_ERROR` when no arm matches, through the same fused opcode as the enum case | P8 |
| `34_match_consumed_result` | a `match` expression's result, once its own closing `POP` retires the synthetic subject local, is exposed as a named local's own value — `PRINT` and `DEFINE_GLOBAL` each need their own fold-aware read, the same way `RETURN` and `SET_GLOBAL` already do | P1, P2 |
| `37_invoke_field_bound_native_method` | a bound built-in method stored in an instance field and invoked through the field name drives `INVOKE`'s field-shadow arm, not `GET_PROPERTY` followed by `CALL` (spec/04-semantics.md) | P5, P6 |
| `38_bound_native_method_identity` | a Map or File method read through `GET_PROPERTY` (`m.has`) is a fresh per-read bound value — no two reads are the same object, the rule `spec/03-types.md` gives a user-class bound method | P5, P6 |
| `40_reflection` | the reflection introspection natives (`type`, `fields`, `methods`, `getField`, `setField`, `hasField`, `callMethod`) must run byte-identically on every backend — native, JVM, and QBE alike (`src/stdlib/reflect_api.cpp`, `LoxRuntime.registerReflection`); fields/methods use single-element classes so their unspecified iteration order cannot cause a false divergence | none (parity gate) |
| `41_reflect_getfield_non_instance` | `getField()` on a non-Instance receiver is a runtime error on every backend — an `error_probes` entry in `tools/check_jvm_probes.sh` | none (error-parity gate) |
| `42_reflect_setfield_non_instance` | `setField()` on a non-Instance receiver is a runtime error on every backend — an `error_probes` entry | none (error-parity gate) |
| `43_reflect_fields_non_instance` | `fields()` on a non-Instance argument is a runtime error on every backend — an `error_probes` entry | none (error-parity gate) |
| `44_reflect_hasfield_non_instance` | `hasField()` on a non-Instance receiver is a runtime error on every backend — an `error_probes` entry | none (error-parity gate) |
| `45_reflect_methods_non_instance` | `methods()` on a non-Class argument is a runtime error on every backend — an `error_probes` entry | none (error-parity gate) |
| `46_reflect_callmethod_non_instance` | `callMethod()` on a non-Instance receiver is a runtime error on every backend — an `error_probes` entry | none (error-parity gate) |
| `47_reflect_callmethod_closure_method` | `callMethod()` on a closure-backed user method runs on every backend (issue #496): `this` binds to the receiver, forwarded args arrive in order, and a throw inside the method is catchable — a positive-parity `probes` entry | none (parity gate) |
| `62_map_instance_keys` | user-object map keys (issue #469): a class defining both `__hash__` and `__eq__` keys a map, an equal-but-distinct key retrieves the same value, a non-Number `__hash__`, a non-Boolean `__eq__`, a missing-method key, and a key method that writes the map are each a catchable error, and a scalar key and an equal Instance key that share a bucket resolve the same way on every backend — a positive-parity `probes` entry | none (parity gate) |
| `64_net_process` | sockets and subprocess (issue #516): a loopback TCP echo (`listen`/`connect`/`accept`, `close_write`, `read`) and a captured child (`run`) must print byte-identically on every backend — native, JVM, and QBE alike; `tools/check_jvm_probes.sh` names it directly, and the QBE gate walks the directory | none (parity gate) |
| `65_invoke_callable_field` | `obj.field(args)` calls a field that holds a callable Instance (`__call__`), a class, or a bound method, like a plain call does (issue #560) — a positive-parity `probes` entry | none (parity gate) |
| `66_task_spawn_order` | `task.spawn` does not run its function; the spawner runs until it suspends, and new tasks run in spawn order; a Task is `==` only to a handle of the same task — a spec probe | none (spec probe) |
| `67_send_never_suspends` | `task.send` returns `nil` and never suspends the sender; `task.receive` is first in, first out and does not suspend while the mailbox holds a message; `task.pending` is the mailbox length — a spec probe | none (spec probe) |
| `68_mailbox_unbounded` | a mailbox has no bound: a thousand sends to one task never fail, and `task.pending` shows the queue grow — a spec probe | none (spec probe) |
| `69_task_yield` | a `yield` in a spawned task sends it to the back of the run queue and evaluates to `nil`; a `yield` in a coroutine the task resumed goes to its resumer; the main task follows the same rule, at the top level and in a function it calls — a spec probe | none (spec probe) |
| `70_sendable_set` | the sendable set of `spec/03-types.md` over every value kind a program can make: the messages are sent, every other kind raises `SendError`, on the same worker too, with the `SendError` message text — a spec probe | none (spec probe) |
| `71_message_identity` | a send copies nothing: a received Enum value and a returned Task handle are `==` to the originals, and a received String is `==` by its characters — a spec probe | none (spec probe) |
| `72_dead_task_same_worker` | a send to a task that has ended raises `DeadTaskError`, with its message text — a spec probe | none (spec probe) |
| `73_dead_task_dead_worker` | a send to a task whose worker has ended raises `DeadTaskError`; the probe sends until it raises, because the end and the send can race — a spec probe | none (spec probe) |
| `74_worker_isolation` | `task.spawn_worker` defines every top-level declaration on the new worker and runs no other statement, so a top-level `var` is undefined there; globals are per worker; an Enum from another worker matches its patterns; a field, the spawn message, and a value that `task.send` carries there and back each come back `==` — a spec probe | none (spec probe) |
| `75_spawn_worker_send_error` | `task.spawn_worker` with an argument that is not a message raises `SendError`, and no worker starts — a spec probe | none (spec probe) |
| `76_deadlock` | the main task waits in `task.receive()` with no task able to run on any worker: the program ends with `DeadlockError`, which no `try` catches and which runs no deferred call — a spec probe | none (spec probe) |
| `77_receive_across_native` | a `task.receive()` that would suspend inside a native callback raises `YieldAcrossNativeError`; one that finds a message works there — a spec probe | none (spec probe) |
| `78_receive_in_coroutine` | a receive inside a coroutine suspends the whole task; the coroutine stays `"running"`, so another task's resume of it is `RunningCoroutineError` — a spec probe | none (spec probe) |
| `79_uncaught_fault_in_task` | an uncaught throw in a spawned task ends the program after the task's own deferred calls run; the main task's `try` does not catch it, and a second task that would wake the main task never runs — a spec probe | none (spec probe) |
| `80_main_end_abandons` | the program ends when the main task ends: a task that has not run never runs, and a waiting task's deferred call does not run — a spec probe | none (spec probe) |
| `81_exit_from_task` | `exit(code)` in a spawned task ends the program at once — a spec probe | none (spec probe) |
| `82_send_order_across_workers` | messages from one worker to one task arrive in the order of the sends; a handle a worker sends of itself is `==` to the one `task.spawn_worker` returned — a spec probe | none (spec probe) |
| `83_blocking_call_blocks_one_worker` | a blocking call blocks only its own worker: one worker waits for ever in `Server.accept()`, and the main task on another worker keeps running and ends the program; an implementation that blocks every worker hangs and fails on the probe's `TIMEOUT` — a spec probe | none (spec probe) |
| `bootstrap-only/one_thread_blocking_call` | the bootstrap interpreter runs every worker on one host thread, so a call of class blocks (`run`) on a worker also blocks the main task (spec/README.md, Conformance, Parallel workers) — a spec probe that only the bootstrap gate runs | none (spec probe) |
| `84_spawn_worker_entry_closure` | `task.spawn_worker` with a function that is not from a top-level `fun` declaration (a nested function) is a fatal runtime error — a spec probe | none (spec probe) |
| `85_task_value` | a Task is truthy, has type `Task` and the form `<task>`, is not a valid map key (`InvalidMapKeyError`), and is not iterable (fatal) — a spec probe | none (spec probe) |
| `86_spawn_arity` | a spawned function runs with no arguments under the usual arity check; the uncaught `ArityError` in the task ends the program, so a second task that would wake the main task never runs — a spec probe | none (spec probe) |
| `87_yield_in_map_hash` | a `yield` in `__hash__` that a map write calls raises `YieldAcrossNativeError`, in the main task outside every coroutine too — a spec probe | none (spec probe) |
| `88_yield_in_map_eq` | a `yield` in `__eq__` that a map calls on a hash collision raises `YieldAcrossNativeError`, in the main task outside every coroutine too — a spec probe | none (spec probe) |
| `89_yield_in_defer` | a `yield` in a deferred call, and a `task.receive()` on an empty mailbox in a deferred call, raise `YieldAcrossNativeError`, in the main task outside every coroutine too — a spec probe | none (spec probe) |
| `90_credit_channel_bound` | the credit channel of `examples/credit_channel.lox` bounds the mailbox of a slow consumer: plain sends make `task.pending` reach the full count, and over a channel of capacity N the consumer's `task.pending` never exceeds N, which is within the bound of N plus one control slot per peer, on one worker and with the producer on a second worker — a spec probe | none (spec probe) |
| `91_credit_channel_deadlock` | a producer with no credit waits on its own `task.receive()`: the consumer never returns a credit, and the program ends with `DeadlockError` after the producer sends N items — a spec probe; `test/test_task.cpp` checks that the native report names both tasks | none (spec probe) |
| `92_deadlock_report` | the `DeadlockError` report carries the message of `spec/04-semantics.md`, Worker and Task Faults, on stderr; the main task and a spawned task both wait in `task.receive()` — a spec probe that pins the message text on every consumer | none (spec probe) |
| `93_task_spawn_function_boundmethod` | `task.spawn` accepts every Function and every BoundMethod — a native function (`clock`) and a bound native method (`m.keys`), not only a user closure (issue #608, spec/04-semantics.md, task.spawn step 1) — a spec probe | none (spec probe) |
| `94_coroutine_create_function_boundmethod` | `coroutine.create` accepts every Function and every BoundMethod — a native function (`clock`) and a bound native method (`m.keys`) each make a coroutine whose first resume returns the entry's result (issue #608, spec/05-stdlib.md, coroutine.create) — a spec probe | none (spec probe) |
| `95_cpu_bound_task_across_workers` | a task that computes without a suspend point stops only its own worker: 64 workers each run one spawned CPU-bound task, and the main task receives one message from every worker — a spec probe; an implementation with one carrier for each processor hangs, and the probe's `TIMEOUT` catches it; a machine with 64 or more processors does not show the defect, so the probe cannot fail there; it does not bind the bootstrap interpreter, whose `NOT-BINDING` line names the probe below | none (spec probe) |
| `96_cpu_bound_coroutine_across_workers` | the same rule for a coroutine: 64 workers each resume one CPU-bound coroutine, and the main task receives one message from every worker — a spec probe with the same `TIMEOUT`, the same 64-worker limit, and the same bootstrap exception | none (spec probe) |
| `97_class_pattern_instance` | a class pattern matches an instance of its class or of a subclass, and no other value, in each form: the bare name, the named-field form, an or-chain, and the `@`-binding; a bare class name in the arm body still names the class; the last `match` has no arm that matches and raises `MatchError` (issue #635) — a spec probe | none (spec probe) |
| `98_class_name_field_binding` | a field name in a class pattern (`Box{Item}`) is a binding, also when a global class has that name — a spec probe | none (spec probe) |
| `99_class_name_ctor_arg_binding` | a name in a positional constructor pattern (`W(Shape)`) is a binding, also when a global class has that name — a spec probe | none (spec probe) |
| `100_class_name_list_elem_binding` | a name in a sequence pattern (`[Shape, b]`) is a binding, also when a global class has that name — a spec probe | none (spec probe) |
| `101_class_declared_after_match` | a bare pattern name is a class test only when a global class of that name is declared earlier in the source; the test reads the global when it runs, so a name whose global no longer holds a class matches no value — a spec probe | none (spec probe) |
| `102_string_cr_escape` | the `\r` escape in a string literal is one carriage return (U+000D), and the characters around it stay in place (`spec/01-lexical.md`, string escapes); read with `len` and `ord`, so no CHECK line holds a carriage return (issue #651) — a spec probe | none (spec probe) |
| `103_undefined_global` | a global is undefined until its declaration runs: a read, an assignment, and a call that reads it each raise a catchable `UndefinedVariableError`, and the same names work after the declaration; it covers the QBE backend's unbound global slot (issue #592) — a spec probe | none (spec probe) |
| `104_for_in_not_iterable_fatal` | a for-in over a value that is not a List, String, Map, or Coroutine is a halting fault: the fault occurs, the program prints nothing and exits non-zero (`spec/04-semantics.md`, Halting Faults; issue #617) — a spec probe | none (spec probe) |
| `105_return_folded_match` | a function returns a `match` expression: the result is a named local, so `RETURN` sees operand depth 0. Both the sparse literal-arm form and the enum `JUMP_TABLE` form must return the right value on every backend (issue #647) — a spec probe | P1, P8 |
| `106_enum_name_field_binding` | a field name in a class pattern (`Box{Red}`) is a binding, also when an enum constructor has that name (issue #648) — a spec probe | none (spec probe) |
| `108_enum_bare_name_tag_test` | a constructor pattern with no field list (`Opt.Some`) is a tag test also for a constructor with fields, alone, in an `or`-chain and as the sub-pattern of an `@`-binding (issue #648) — a spec probe | none (spec probe) |
| `109_bare_name_class_over_constructor` | a bare pattern name is a class test, never a constructor test, also where an enum constructor has that name; `E.Foo` is the constructor test — a spec probe | none (spec probe) |
| `110_index_assign_eval_order` | an index assignment evaluates the collection, the index and the value before it checks the target or the index: a collection expression's effect prints before the index's, a List, an invalid map key and a non-indexable target print `VALUE` before their catchable fault, a List check sees a List the value grew, and a String prints `INDEX` and `VALUE` before its halting fault (`spec/04-semantics.md`, Index Set; `spec/README.md`, Conformance; issue #751) — a spec probe | none (spec probe) |
| `111_task_spawn_native_entry_receive_raises` | a task whose entry is a native function cannot suspend in `task.receive`: the native has no frame to rebuild, so the receive raises `YieldAcrossNativeError` (`spec/04-semantics.md`, task.receive step 3, issue #723) — a spec probe | none (spec probe) |
| `112_coroutine_native_entry_receive_raises` | a coroutine whose entry is a native raises `YieldAcrossNativeError` on a receive with an empty mailbox, the resumer catches it, and the coroutine becomes dead (`spec/04-semantics.md`, co.resume step 5, issue #723) — a spec probe | none (spec probe) |
| `113_coroutine_native_resume_entry_receive_raises` | a native entry that resumes another coroutine keeps the host frame on the chain: the inner receive raises, and both coroutines are dead (issue #723) — a spec probe | none (spec probe) |
| `114_task_spawn_native_resume_entry_receive_raises` | the same native resume-entry chain inside a spawned task: the task has no handler, so the receive fault ends the program (issue #723) — a spec probe | none (spec probe) |
| `115_task_spawn_native_entry_receive_with_message` | a receive below a native entry that finds a message returns at once, so the task ends; a second send then raises `DeadTaskError`, which proves the task consumed the message and is not receiving (issue #723) — a spec probe | none (spec probe) |
| `116_coroutine_native_entry_receive_with_message` | a coroutine whose entry is a native returns that native's result, and the coroutine is dead; the message is already present, so no suspension happens (issue #723) — a spec probe | none (spec probe) |
| `117_coroutine_native_entry_for_in` | a for-in over a coroutine whose native entry returns without yielding runs its body zero times and leaves the coroutine dead (issue #723) — a spec probe | none (spec probe) |
| `118_list_pop_read_faults` | a List built-in method is not a value: a read of `l.pop` without a call is a halting fault, while `l.append(x)`, `l.pop()` and `l.remove(x)` still run (`spec/04-semantics.md`, Property Get step 6 and Halting Faults; issue #707) — a spec probe | none (spec probe) |
| `119_defer_list_method_callee_faults` | the callee of `defer` is evaluated as steps 1-2 of Function Call, so `defer l.append(1)` faults on the property read at the defer statement (`spec/04-semantics.md`, defer Statement and Property Get step 6; issue #674) — a spec probe | none (spec probe) |
| `121_class_pattern_missing_field` | a name in the braces of a class pattern is a property read of the matched instance: a nil-valued field binds nil, a method name binds a bound method, and a name that is neither is a halting fault (`spec/04-semantics.md`, match Expression, "Class patterns", and Property Get; issue #748) — a spec probe | none (spec probe) |
| `122_destructure_property_reads` | a destructuring declaration reads each name as a property read: a Map gives a bound method, an Error gives `kind` or the catchable `UndefinedPropertyError` (`spec/04-semantics.md`, Destructuring Declaration; issue #748) — a spec probe | none (spec probe) |
| `123_destructure_missing_field` | a destructuring declaration whose name is neither a field nor a method of an instance is a halting fault (`spec/04-semantics.md`, Destructuring Declaration; issue #748) — a spec probe | none (spec probe) |
| `124_destructure_non_instance_faults` | a destructuring declaration whose source is a Number is a halting fault, also inside a `try`, because a Number is not in Property Get steps 2-5 (`spec/04-semantics.md`, Destructuring Declaration and Property Get step 6; issue #748) — a spec probe | none (spec probe) |
| `125_map_destructure_missing_name` | a Map is in Property Get steps 2-5, so a destructured name that is not a Map method is the Map's own halting fault (`spec/04-semantics.md`, Destructuring Declaration and Property Get step 2; issue #748) — a spec probe | none (spec probe) |
| `126_math_property_missing_name` | the math object has fixed fields, so a name that is not a math function or constant is a halting property fault, also through destructuring (`spec/04-semantics.md`, Property Get steps 7-9; issue #748) — a spec probe | none (spec probe) |
| `127_map_literal_eval_order` | a map literal evaluates every key-value pair in source order before it validates any key, and validates every key before it inserts any pair: a later pair still runs after an earlier invalid key, a valid Instance key's `__hash__` does not run when a later key is invalid, and a duplicate key keeps the last value (`spec/04-semantics.md`, Map Literal, steps 1-3; issue #754) — a spec probe | none (spec probe) |
| `128_underscore_structural_pattern` | a `_` followed by `(` or `{` is a structural pattern head, not the wildcard, so it can name a constructor with fields (`spec/02-syntax.md`, armPat) — a spec probe | none (spec probe) |
| `129_enum_shared_constructor_name` | two enums may share a constructor name, and a constructor pattern matches only values of its own enum, also at the same position (issue #691, issue #696) (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `130_match_or_literal_alternatives` | `or` joins literal alternatives, and a literal and a constructor pattern in one arm (issue #756) (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `131_enum_bare_constructor_name` | a constructor name alone is an ordinary variable in an expression and a binding in a pattern (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `132_enum_name_alone_rejected` | the enum name with no `.` and constructor after it is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `133_enum_unknown_constructor_rejected` | `E.B` with no constructor `B` in `E` is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `134_enum_name_as_local_rejected` | a local variable with the name of an enum is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `135_enum_name_global_collision_rejected` | a global variable with the name of an enum is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `136_enum_use_before_declaration_rejected` | `E.A` before the declaration of `E` in the source is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `137_enum_name_assignment_rejected` | an assignment to an enum name is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `138_enum_constructor_assignment_rejected` | an assignment to `E.A` is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `139_ctor_pattern_field_count_rejected` | a positional constructor pattern with fewer names than fields is a compile error (issue #747) (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `140_ctor_pattern_unknown_constructor_rejected` | a constructor pattern `E.B` with no constructor `B` in `E` is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `141_match_comma_chain_rejected` | a comma between literal patterns is a parse error (issue #756) (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `142_bare_positional_pattern_rejected` | a positional pattern with no enum name, `A(x)`, is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `143_exhaustiveness_per_enum_rejected` | a match with constructor patterns of two enums checks exhaustiveness for each enum, also when the first enum is complete (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `144_ctor_pattern_too_many_fields_rejected` | a positional constructor pattern with more names than fields is a compile error (issue #747) (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `145_ctor_pattern_non_enum_no_match` | a constructor pattern does not match a value that is not an enum value, and the match goes on to the next alternative or arm (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `146_enum_hides_builtin_global` | an enum name may be the name of a built-in global, and the enum hides the built-in in the whole program (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `147_enum_name_as_parameter_rejected` | the enum name used for a parameter, in a function before the enum declaration is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `148_enum_name_as_pattern_binding_rejected` | the enum name used for a pattern binding is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `149_enum_name_as_catch_variable_rejected` | the enum name used for a `catch` variable is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `150_enum_name_as_for_in_variable_rejected` | the enum name used for a `for`-in variable is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `151_enum_name_as_local_function_rejected` | the enum name used for a local function is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `152_enum_name_in_destructuring_rejected` | the enum name used for a name in a destructuring declaration is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `153_enum_name_as_at_binding_rejected` | the enum name used for an `@`-binding name is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `154_enum_name_as_local_class_rejected` | the enum name used for a local class is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `155_enum_qualified_constructor` | a program writes a constructor as `E.A` in expressions and in positional, named, tag-only and `@` patterns; a constructor is a value, and `str` names the enum and the constructor (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `156_builtin_before_enum_declaration_rejected` | a call of a built-in global before the declaration of an enum with its name is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `157_enum_name_before_declaration_rejected` | a bare enum name before its declaration is a compile error (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `158_enum_name_as_member_name` | a constructor, a constructor field, a method and a property may have the name of an enum (`docs/decisions/enum-constructor-namespaces.md`, mission #771) — a spec probe | none (spec probe) |
| `160_dense_match_non_enum_subject` | a match whose arms test every constructor of one enum raises MatchError for a value that is not an enum value; such a match can compile to one tag dispatch (`JUMP_TABLE`), so this checks that path — a spec probe | none (spec probe) |
| `161_ctor_field_underscore_binds_nothing` | a field name `_` in a constructor pattern binds nothing, so an `or` alternative with `_` matches one with no field, and `_` can appear twice in one pattern (issue #797) — a spec probe | none (spec probe) |
| `162_match_folded_into_binary_in_loop` | a `match` folded into an operand of a binary expression inside a loop; QBE's register promotion once kept the waiting left operand in a register and wrote it back over the binary result (issue #786) — a spec probe | QBE |
| `163_match_and_or_operand` | a `match` expression as an operand of `and`/`or`, on the left and on the right: the match path holds the result in its synthetic named local while the other path arrives with a temporary, so the join must turn both into the same named local before the merge check sees them (issue #817); it has no STATUS line, because the bootstrap interpreter does not parse a `match` expression yet | P1, P2, P3 |
| `243_number_format` | the shortest Number string form at every boundary — the two zeroes, the special values, and the notation thresholds of spec/03-types.md's edge table (`docs/decisions/number-print-format.md`) — a spec probe | none (spec probe) |
| `164_folded_match_deficit_two_or_more` | a folded `match` result with two or more live sibling operands below it (issue #821): the compiler reserves one phantom local per live sibling, so every operand below the match folds too, and `normalizeFoldedOperands` loads them all back, bottom first, in ascending slot order. Covers `ADD`, `CALL`, `BUILD_LIST`, a class constructor call, `SET_PROPERTY`, `SET_INDEX`, a deferred call, the `and`/`or` result shapes, a sandwiched match with a genuine operand above it, and two matches on one consumer | P2, P5, P7, P8 |
| `165_int_literals` | every form of an Int literal prints as its decimal digits: the suffix, hex and binary, leading zeros, and a 64-bit pattern | none (spec probe of the Int kind, N2 #826) |
| `166_int_literal_limits` | the accepted limit of each Int literal rule: the largest decimal, the smallest through the unary-minus exception, 64-bit hex and binary | none (spec probe of the Int kind, N2 #826) |
| `167_int_decimal_above_max_rejected` | a decimal Int literal one above the largest Int is a static error | none (spec probe of the Int kind, static error) |
| `168_int_decimal_far_above_max_rejected` | a decimal Int literal far above the largest Int is a static error | none (spec probe of the Int kind, static error) |
| `169_int_decimal_min_in_parens_rejected` | the unary-minus exception needs the literal as the direct operand: a parenthesis is a static error | none (spec probe of the Int kind, static error) |
| `170_int_decimal_below_min_rejected` | a unary minus before 9223372036854775809i is a static error | none (spec probe of the Int kind, static error) |
| `171_int_decimal_min_binary_minus_rejected` | the unary-minus exception does not cover a binary minus | none (spec probe of the Int kind, static error) |
| `172_int_hex_65_bits_rejected` | a hex literal whose value needs 65 bits is a static error | none (spec probe of the Int kind, static error) |
| `173_int_binary_65_bits_rejected` | a binary literal whose value needs 65 bits is a static error | none (spec probe of the Int kind, static error) |
| `174_int_fractional_suffix_rejected` | a literal with a fractional part and the suffix is a static error | none (spec probe of the Int kind, static error) |
| `175_int_fractional_zero_suffix_rejected` | an integer-valued fractional literal with the suffix is a static error | none (spec probe of the Int kind, static error) |
| `176_int_suffix_detached_rejected` | the suffix is part of the token: a space before it is a syntax error | none (spec probe of the Int kind, static error) |
| `177_int_equality_kinds` | `==` and `!=` on Ints compare by value, never across kinds; the constant pool keeps `1` and `1i` apart; `in` and `remove` follow `==` | none (spec probe of the Int kind, N2 #826) |
| `178_int_map_keys` | an Int is a valid map key that hashes by value: `1` and `1i` are two keys, and two Ints of one value are one key | none (spec probe of the Int kind, N2 #826) |
| `179_int_printing` | an Int prints as its exact decimal digits, alone and nested in a List, a Map and an Enum; a Number prints its shortest form, which is the Int's text below `2^53` and can differ above it; `type` names the kind | none (spec probe of the Int kind, N2 #826) |
| `180_int_match_patterns` | a literal pattern of `match` follows `==`: `1i` matches the Int and not the Number, for inline and heap-held Ints | none (spec probe of the Int kind, N2 #826) |
| `181_int_messages` | an Int is always a message, inline or heap-held, alone or as a field of an Enum, and it arrives equal to what was sent | none (spec probe of the Int kind, N2 #826) |
| `182_int_boxed_gc` | Ints that an implementation may hold in the heap survive collections and stay equal to their literals | none (spec probe of the Int kind, N2 #826) |
| `184_int_fault_math_int` | `math.floor` of an Int is a halting fault: an Int is not a Number | none (spec probe of the Int kind, N2 #826) |
| `185_int_truthiness` | an Int is always truthy, `0i` included; `!` of an Int is `false` | none (spec probe of the Int kind, N3 #827) |
| `186_int_arithmetic` | `+`, `-`, `*` and unary `-` on two Ints wrap in two's complement, for values inside and outside the range of an inline Int | none (spec probe of the Int kind, N3 #827) |
| `187_int_division` | `/` is floor division and `%` is floor modulo on two Ints, with the sign cases, the smallest Int, and `a == (a / b) * b + a % b` | none (spec probe of the Int kind, N3 #827) |
| `188_int_comparison` | `<`, `<=`, `>` and `>=` on two Ints compare by signed value across the whole range, including neighbours of the range of an inline Int | none (spec probe of the Int kind, N3 #827) |
| `189_int_bit_logic` | `&`, `|`, `^` and `~` work on all 64 bits, the sign bit included | none (spec probe of the Int kind, N3 #827) |
| `190_int_shifts` | `<<` shifts left and wraps, `>>` keeps the sign bit, `>>>` fills with zero bits; counts from 0 to 63 | none (spec probe of the Int kind, N3 #827) |
| `191_int_precedence` | the bit operators sit between the comparisons and `+` `-`, in the order of Python; the shifts associate to the left; `~` is unary | none (spec probe of the Int kind, N3 #827) |
| `192_int_edge_cases` | the rows of the Int edge-case table: the smallest Int `/ -1i` and `% -1i`, its negation, the largest Int `+ 1i`, `1 == 1i`, and a truthy `0i` | none (spec probe of the Int kind, N3 #827) |
| `193_int_mixed_kind_faults` | an Int with a Number, in either order, is a type fault on every operator but `==` and `!=`; a bit operator faults on a Number or any other kind | none (spec probe of the Int kind, N3 #827) |
| `194_int_operator_faults` | a zero divisor, a shift count outside 0 to 63, and a shift count or operand that is not an Int are catchable faults with their own kinds | none (spec probe of the Int kind, N3 #827) |
| `195_int_bit_operator_no_protocol` | a bit operator has no operator protocol: an Instance operand is a BitwiseTypeError on either side, whatever methods its class defines | none (spec probe of the Int kind, N3 #827) |
| `196_int_operator_result_check` | the result check of an operator method does not change: an Int is not a Number, so `__len__` and `__hash__` may not return one | none (spec probe of the Int kind, N3 #827) |
| `197_int_wrap_churn` | a loop that makes thousands of Ints outside the inline range, mixing them with `*`, `+`, `^`, and `>>>`, keeps exact bits across collections | none (spec probe of the Int kind, N3 #827) |
| `198_int_flag_set` | purpose: a flag set in one Int, with flags in the top two bits | none (spec probe of the Int kind, N3 #827) |
| `199_int_bitboard` | purpose: a 64-square bitboard, with popcount by `b & (b - 1i)` and knight moves by shifts and masks | none (spec probe of the Int kind, N3 #827) |
| `200_int_hash_mix_splitmix` | purpose: a 64-bit hash mix (splitmix64), with the wrap in `*` and `+`, `>>>`, and `^`, over hexadecimal constants | none (spec probe of the Int kind, N3 #827) |
| `201_int_conversions` | `int` converts an integral Number or a decimal String to an Int, `float` converts an Int or a String to a Number; the range ends and the rounding of `float` | none (spec probe of the Int kind, N4 #828) |
| `202_int_index` | a List or String index, a slice bound, and an enum field index accept an Int; a Map index is a key; an Int that no index reaches is out of bounds | none (spec probe of the Int kind, N4 #828) |
| `203_integer_module` | the `integer` module: `min_value`, `max_value`, `abs`, `min`, `max`, `udiv`, `urem`, `ult`, `ustr`, and `parse_unsigned` | none (spec probe of the Int kind, N4 #828) |
| `204_int_hash_mix_fnv` | purpose: FNV-1a over the bytes of a String, with `int(ord(c))`, `^`, and a `*` that wraps | none (spec probe of the Int kind, N4 #828) |
| `205_int_fault_fractional` | `int` of a fractional Number is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `206_int_fault_nan` | `int` of a NaN is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `207_int_fault_infinity` | `int` of an infinity is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `208_int_fault_negative_infinity` | `int` of a negative infinity is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `209_int_fault_out_of_range` | `int` of the Number 2^63 is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `210_int_fault_below_range` | `int` of a Number below -2^63 is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `211_int_fault_string_fractional` | `int` of the String "1.5" is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `212_int_fault_string_trailing_text` | `int` of a String with text after the digits is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `213_int_fault_string_hex` | `int` of a hex String is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `214_int_fault_string_overflow` | `int` of a decimal String above the largest Int is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `215_int_fault_string_empty` | `int` of the empty String is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `216_int_fault_string_space` | `int` of a String with a space is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `217_int_fault_other_kind` | `int` of `nil` is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `218_float_fault_string_not_number` | `float` of a String that is not a number is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `219_float_fault_string_exponent` | `float` of a String in exponent form is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `220_float_fault_string_empty` | `float` of the empty String is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `221_float_fault_other_kind` | `float` of `nil` is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `222_integer_fault_abs_number` | `integer.abs` of a Number is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `223_integer_fault_min_number` | `integer.min` with a Number argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `224_integer_fault_max_number` | `integer.max` with a Number argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `225_integer_fault_udiv_number` | `integer.udiv` with a Number argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `226_integer_fault_urem_number` | `integer.urem` with a Number argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `227_integer_fault_ult_number` | `integer.ult` with a Number argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `228_integer_fault_ustr_number` | `integer.ustr` with a Number argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `229_integer_fault_parse_unsigned_int` | `integer.parse_unsigned` with an Int argument is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `230_integer_fault_udiv_zero` | `integer.udiv` with a zero divisor is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `231_integer_fault_urem_zero` | `integer.urem` with a zero divisor is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `232_integer_fault_parse_unsigned_too_large` | `integer.parse_unsigned` of 2^64 is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `233_integer_fault_parse_unsigned_sign` | `integer.parse_unsigned` of a signed String is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `234_integer_fault_parse_unsigned_empty` | `integer.parse_unsigned` of the empty String is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `235_int_fault_slice_negative` | a slice bound that is a negative Int is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `236_int_fault_enum_index_out_of_range` | an enum field index that is an Int past the last field is a halting fault | none (spec probe of the Int kind, N4 #828) |
| `237_int_decimal_min_index_rejected` | the unary-minus exception needs the literal as the whole operand: an index after it is a static error, not a fault of the index | none (spec probe of the Int kind, static error) |
| `238_int_decimal_min_property_rejected` | the same for a property read after the literal | none (spec probe of the Int kind, static error) |
| `239_int_decimal_min_call_rejected` | the same for a call after the literal | none (spec probe of the Int kind, static error) |
| `240_int_suffix_before_in_rejected` | an `i` directly after the digits is the suffix, so `1in [1, 2]`, a valid program before the suffix existed, is a static error; a valid program today, so it fails on every consumer | none (spec probe of the Int kind, N2 #826) |
| `241_int_suffix_before_if_rejected` | the same for the guard `case 1if t` | none (spec probe of the Int kind, N2 #826) |
| `242_int_fractional_suffix_before_in_rejected` | the same rule for a fractional literal: `1.5in [1.5]`, a valid program before the suffix existed, is the literal `1.5i` and a name, a static error; a valid program today, so it fails on every consumer | none (spec probe of the Int kind, N2 #826) |
| `244_int_fractional_suffix_before_if_rejected` | the same for the guard `case 1.5if t` | none (spec probe of the Int kind, N2 #826) |
| `245_int_uppercase_hex_prefix_rejected` | the hexadecimal prefix is `0x` in lower case only: `0XFF` is the Number `0` and the name `XFF`, a static error; every consumer rejects it today | none (spec probe of the Int kind, static error) |
| `246_int_hex_suffix_rejected` | a hexadecimal literal takes no suffix: `0xFFi` is the Int `0xFF` and the name `i`, a static error; every consumer rejects it today | none (spec probe of the Int kind, static error) |
| `247_int_binary_suffix_rejected` | a binary literal takes no suffix: `0b1i` is the Int `0b1` and the name `i`, a static error; every consumer rejects it today | none (spec probe of the Int kind, static error) |
| `248_int_hex_name_after_literal_rejected` | `a` is a hexadecimal digit, so the longest match reads `0xFFa` and `nd` is a name after a literal, a static error; a scanner that stops the hex literal early reads `0xFF and true` | none (spec probe of the Int kind, static error) |
| `249_int_hex_prefix_no_digit_rejected` | the `0x` prefix needs one digit of its base: `0x` alone is the Number `0` and the name `x`, a static error; a scanner that takes the prefix greedily reads an Int with no digits | none (spec probe of the Int kind, static error) |
| `250_number_literal_range` | a `NUMBER` literal far outside the range of a double is valid and denotes the nearest double: 400 `9`s print `inf`, and a fraction with 400 zeros after the point prints `0` (spec/01-lexical.md, "Number and Int Literals", the range of a Number literal; issue #850) — a spec probe whose table rows `tools/check_number_literal_range.py` checks | none (spec probe) |
| `251_number_literal_range_ends` | the rounding boundary at each end of the double range: the largest finite double's 309 digits, the 309-digit decimal just above it, and the 309-digit midpoint between it and 2^1024 print `1.7976931348623157e+308`, `1.7976931348623157e+308`, and `inf`; the decimal `0.` followed by 323 zeros and a `5`, the decimal just below it, and the 1075-place midpoint between zero and the smallest subnormal print `5e-324`, `5e-324`, and `0` (spec/01-lexical.md, "Number and Int Literals", the range of a Number literal; issue #850) — a spec probe whose table rows `tools/check_number_literal_range.py` checks | none (spec probe) |
| `252_float_string_range` | `float()` gives the nearest Number to the decimal that its String names, so a String at the top midpoint is an infinity and one at the bottom midpoint is zero, and the sign of the String applies to that result: `-inf`, `5e-324`, `-5e-324`, `0`, and a negative zero shown through `1 / x` (spec/05-stdlib.md, `float`; issue #850) — a spec probe of the sign branch of `src/decimal_number.h`; the bootstrap interpreter has no `float` builtin yet (N6 #830) | none (spec probe) |
| `253_number_literal_sixteen_digits` | a fraction of 16 digits keeps the value its digits spell, which a parser that accumulates the fraction into one Number cannot do: `0.9999999999999999` prints itself and is not `1`, `0.9007199254740993` (the numerator is 2^53 + 1) prints itself and is not the double below it, and a List index of the first is the catchable `IndexNotIntegerError` of `spec/04-semantics.md`, Index Get step 4b (issue #772, fixed in #867; issue #870) — a spec probe | none (spec probe) |
| `254_number_literal_seventeen_digits` | a reader that rounds the decimal text to 17 significant digits is wrong on this literal: the literal is the midpoint between `1.0` and its successor plus one digit, so the nearest double is `1.0000000000000002` while the text rounded to 17 digits reads back as `1.0`, and `== 1` is `false`. Probe 251 already fails that reader at its `overflow` and `overflow-midpoint` rows; this probe holds the same class in a fraction, where probes 243, 250 and 253 pass it (spec/01-lexical.md, "Number and Int Literals", the range of a Number literal; issue #877) — a spec probe | none (spec probe) |
| `255_socket_connect_refused` | `connect` to a port that no Server holds raises a catchable `NetworkError` and the program goes on, on every consumer (spec/05-stdlib.md, `connect`; spec/04-semantics.md, Runtime Errors; issue #726) — a spec probe | none (spec probe) |
| `256_socket_listen_in_use` | `listen` on a port that a Server already holds raises a catchable `NetworkError` (spec/05-stdlib.md, `listen`; issue #726) — a spec probe | none (spec probe) |
| `257_socket_closed_errors` | a read on a closed Socket, a write on a closed Socket, a write after `close_write()`, and `accept()` on a closed Server each raise a catchable `SocketClosedError` (spec/05-stdlib.md, Socket and Server; issue #726) — a spec probe | none (spec probe) |
| `258_socket_write_peer_closed` | a write to a peer that has closed raises a catchable `NetworkError` after the kernel reports the closed connection, and no signal ends the program; the loop writes until the fault because the first writes can succeed (spec/05-stdlib.md, Socket; issue #726) — a spec probe | none (spec probe) |
| `259_socket_read_after_write_fault` | after a write to a closed peer raises `NetworkError`, a read still returns the bytes the peer sent before it closed, and raises no fault; the stdio error flag of the failed write must not reach the read (spec/05-stdlib.md, Socket; issue #726) — a spec probe | none (spec probe) |
| `260_sleep_suspends_one_task` | `sleep` suspends only its task: a task of the same worker runs during the sleep (spec/04-semantics.md, Suspend Points) — a spec probe (mission #711); it binds every implementation, the bootstrap interpreter too (`docs/decisions/concurrency-semantics-grounding.md`, D2) | none (spec probe) |
| `261_accept_suspends_one_task` | `Server.accept` suspends only its task: the task that connects runs during the wait; an implementation that blocks the worker times out — a spec probe (mission #711) | none (spec probe) |
| `262_socket_read_suspends_one_task` | `Socket.read` suspends only its task: the task that sends the data runs during the wait — a spec probe (mission #711) | none (spec probe) |
| `263_socket_readline_suspends_one_task` | `Socket.readline` suspends only its task: the task that sends the line runs during the wait — a spec probe (mission #711) | none (spec probe) |
| `264_socket_read_bytes_suspends_one_task` | `Socket.read_bytes` suspends only its task: the task that sends the bytes runs during the wait — a spec probe (mission #711) | none (spec probe) |
| `265_socket_readlines_suspends_one_task` | `Socket.readlines` suspends only its task: the task that sends the lines runs during the wait — a spec probe (mission #711) | none (spec probe) |
| `266_socket_write_suspends_one_task` | `Socket.write` of a string larger than the connection suspends only its task: a task of the same worker runs, and the main task then reads the whole string — a spec probe (mission #711) | none (spec probe) |
| `267_socket_writeline_suspends_one_task` | `Socket.writeline` of a string larger than the connection suspends only its task, as `write` does — a spec probe (mission #711) | none (spec probe) |
| `268_connect_numeric_address_pair` | `connect` to a numeric address and the `accept` of that connection, in two tasks of one worker, both finish; no order is checked, because whether the connection must be waited for depends on the network. The probe does not show that `connect` suspends its task. Native holds that property in the unit test `ConnectWaitTest.ASlowConnectSuspendsOnlyTheCallingTask` (`test/test_connect_wait.cpp`); the JVM, QBE and bootstrap backends have no test of it — a spec probe (mission #711) | none (spec probe) |
| `269_process_readline_blocks_worker` | `Process.readline` still blocks its worker: a task of the same worker runs only after the call returns (class `blocks`, spec/05-stdlib.md, Blocking calls) — a spec probe (mission #711) | none (spec probe) |
| `270_run_blocks_worker` | `run` still blocks its worker: a task of the same worker runs only after the call returns — a spec probe (mission #711) | none (spec probe) |
| `271_input_in_task_blocks_worker` | `input()` in a task that shares its worker returns its line, and the other task runs after it; the input is ready at once, so the probe shows no wait. The probe does not show that `input()` blocks the worker. No backend has a test of that property: native has no unit test for `input()` in a task, and the JVM, QBE and bootstrap backends have none — a spec probe (mission #711) | none (spec probe) |
| `272_context_str_blocks_worker` | a `sleep()` inside `__str__` blocks the worker and raises nothing (spec/04-semantics.md, Contexts where a task cannot suspend); the context `__str__` — a spec probe (mission #711) | none (spec probe) |
| `273_context_map_key_blocks_worker` | a `sleep()` inside a map key's `__hash__` blocks the worker and raises nothing; the context map key — a spec probe (mission #711) | none (spec probe) |
| `274_context_call_method_blocks_worker` | a `sleep()` inside a method that `callMethod` calls blocks the worker and raises nothing; the context `reflect.callMethod` — a spec probe (mission #711) | none (spec probe) |
| `275_context_defer_blocks_worker` | a `sleep()` inside a deferred call blocks the worker and raises nothing; the context deferred call — a spec probe (mission #711) | none (spec probe) |
| `276_context_nested_coroutine_blocks_worker` | a `sleep()` inside a coroutine that `__str__` resumes blocks the worker and raises nothing; the context nested coroutine — a spec probe (mission #711) | none (spec probe) |
| `277_context_native_entry_blocks_worker` | `readline` as the entry of a task (a bound native) blocks the worker for the whole wait and raises nothing; the context native entry — a spec probe (mission #711) | none (spec probe) |
| `278_ready_descriptors_wake_in_registration_order` | two connections that become ready together wake their tasks in the order in which the calls began to wait, which differs from the order in which the connections were opened and became ready (spec/04-semantics.md, Scheduling) — a spec probe (mission #711) | none (spec probe) |
| `279_sleepers_wake_in_deadline_order` | two sleeping tasks wake in the order of their deadlines (spec/04-semantics.md, Scheduling) — a spec probe (mission #711); it binds every implementation, the bootstrap interpreter too (`docs/decisions/concurrency-semantics-grounding.md`, D2) | none (spec probe) |
| `280_waiting_task_is_not_deadlock` | the main task waits in `task.receive()` while the other tasks wait for time or for a Socket: no `DeadlockError` (spec/04-semantics.md, Deadlock) — a spec probe (mission #711) | none (spec probe) |
| `281_close_while_waiting_raises` | `close()` of a Socket and of a Server while a task of the same worker waits on it raises a catchable `SocketClosedError` in the waiting task, in the order of the closes — a spec probe (mission #711) | none (spec probe) |
| `282_for_in_map_changed_while_waiting_is_fatal` | a task waits inside a `for`-in over a Map and another task adds a key: the waiting task halts the program at the next iterator step (spec/04-semantics.md, `for`-in Statement) — a spec probe (mission #711); it binds every implementation, the bootstrap interpreter too (`docs/decisions/concurrency-semantics-grounding.md`, D2) | none (spec probe) |
| `283_sleep_without_wait_returns_at_once` | `sleep(0)` and a `sleep` of a negative duration return at once with no suspension: no other task of the worker runs first (spec/05-stdlib.md, `sleep`) — a spec probe | none (spec probe) |
| `284_coroutine_with_waiting_call_stays_running` | a coroutine whose function waits in `readline` keeps the status `"running"`, and a resume of it from another task raises `RunningCoroutineError` (spec/04-semantics.md, `co.status`) — a spec probe | none (spec probe) |
| `285_no_deferred_call_runs_while_waiting` | no deferred call of a task runs while the task waits in `readline`; it runs when the function returns (spec/04-semantics.md, Suspend Points) — a spec probe | none (spec probe) |
| `286_rearmed_wait_keeps_its_place` | a call that waits again after a partial chunk began to wait at its first wait: when its descriptor and a later call's descriptor become ready together, the earlier call continues first (spec/04-semantics.md, Scheduling) — a spec probe | none (spec probe) |
| `287_connect_within_limit_full_backlog` | `connect_within` on a listener whose queue is full ends with a `NetworkError` when the limit passes; no external network — a spec probe (issue #937) | none (spec probe) |
| `288_connect_within_limit_not_number` | a limit that is not a Number halts the program — a spec probe (issue #937) | none (spec probe) |
| `289_connect_within_limit_zero` | a limit of zero halts the program — a spec probe (issue #937) | none (spec probe) |
| `290_connect_within_limit_negative` | a negative limit halts the program — a spec probe (issue #937) | none (spec probe) |
| `291_connect_within_limit_nan` | a NaN limit halts the program — a spec probe (issue #937) | none (spec probe) |
| `292_connect_three_arguments` | `connect` with a third argument halts the program (arity 2) — a spec probe (issue #937) | none (spec probe) |
| `293_connect_within_limit_succeeds` | `connect_within` returns the Socket when the connection is made in time — a spec probe (issue #937) | none (spec probe) |
| `294_connect_within_arguments` | `connect_within` with 2 arguments halts the program (arity 3) — a spec probe (issue #937) | none (spec probe) |
| `295_connect_within_limit_nil` | a `nil` limit halts the program — a spec probe (issue #937) | none (spec probe) |
| `296_connect_within_numeric_address_pair` | `connect_within` to a numeric address and the `accept`, in two tasks of one worker, both finish — a spec probe (issue #937) | none (spec probe) |
| `300_receive_within_returns_a_message` | `task.receive_within` returns the head at once, nil included, and a message that arrives within the limit ends the wait (spec/04-semantics.md, `task.receive_within`) — a spec probe | none (spec probe) |
| `301_receive_within_limit_passes` | a limit that passes with no message raises the catchable `TimeoutError`, and leaves no stale message behind — a spec probe | none (spec probe) |
| `302_receive_within_limit_zero` | a limit of zero is a runtime error — a spec probe | none (spec probe) |
| `303_receive_within_limit_negative` | a negative limit is a runtime error, also when the mailbox holds a message — a spec probe | none (spec probe) |
| `304_receive_within_limit_nan` | a NaN limit is a runtime error — a spec probe | none (spec probe) |
| `305_receive_within_limit_not_number` | a limit that is not a Number is a runtime error — a spec probe | none (spec probe) |
| `306_receive_within_arity` | `task.receive_within` with the wrong number of arguments is a runtime error — a spec probe | none (spec probe) |
| `307_receive_where_not_a_function` | a `want` that is not a Function or a BoundMethod is a runtime error, also when the mailbox holds a message — a spec probe | none (spec probe) |
| `308_receive_where_skips_and_keeps_order` | `task.receive_where` takes the first selected message, and the skipped messages stay in the mailbox in order — a spec probe | none (spec probe) |
| `309_receive_where_waits_and_tests_each_message_once` | a waiting `task.receive_where` tests each message once, in order, and keeps the rejected ones — a spec probe | none (spec probe) |
| `310_receive_where_within_limit_passes` | `task.receive_where_within` raises `TimeoutError` with the mailbox unchanged, and a selected message within the limit ends the wait — a spec probe | none (spec probe) |
| `311_receive_where_want_throws` | a throw in `want` propagates from the call, on the first test and after a wait, and no message is removed — a spec probe | none (spec probe) |
| `312_receive_where_want_yields` | a `yield` in `want` raises `YieldAcrossNativeError` — a spec probe | none (spec probe) |
| `313_receive_where_want_receives` | a receive of any form in `want` raises `YieldAcrossNativeError`, also when the mailbox holds a message — a spec probe | none (spec probe) |
| `314_context_receive_want_blocks_worker` | a `sleep` in `want` blocks the worker and does not raise: the context `a receive condition` of the contexts table — a spec probe | none (spec probe) |
| `315_receive_within_across_native` | a receive with a limit or a condition that must suspend under a native callback raises `YieldAcrossNativeError`; one that finds a message works there — a spec probe | none (spec probe) |
| `316_receive_within_is_not_deadlock` | a task that waits with a limit prevents `DeadlockError` while its limit can pass — a spec probe | none (spec probe) |
| `317_receive_where_without_limit_is_deadlock` | a receive without a limit, once no limited wait is left, ends the program with `DeadlockError` — a spec probe | none (spec probe) |
| `318_receive_where_in_coroutine` | a receive with a condition in a coroutine suspends the whole task, and the coroutine keeps the status `"running"` — a spec probe | none (spec probe) |
| `319_receive_within_across_workers` | a receive with a limit and a condition takes messages from another worker, in the order of its sends — a spec probe | none (spec probe) |
| `320_limits_pass_in_deadline_order` | tasks whose limit passed join the run queue in the order of their deadlines — a spec probe | none (spec probe) |
| `323_sleep_and_limits_pass_in_deadline_order` | tasks whose sleep expired or whose limit passed join the run queue in the order of their deadlines — a spec probe; it binds every implementation, the bootstrap interpreter too (D2) | none (spec probe) |
| `324_message_wins_over_a_passed_limit` | a message in the mailbox when the task runs again wins over a limit that has passed; the sender has the earlier deadline — a spec probe | none (spec probe) |
| `325_connect_limit_and_other_limits_pass_in_deadline_order` | a passed `connect_within` limit, sleeps and a receive limit join the run queue in one group, in deadline order — a spec probe; it binds every implementation, the bootstrap interpreter too (D2) | none (spec probe) |
| `326_socket_read_some_suspends_one_task` | `Socket.read_some` suspends only its task, and returns the 5 bytes that arrived without waiting for the 100 asked for; the peer does not close until the reader answers (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `327_socket_read_some_end_of_stream` | `read_some` returns the remaining bytes, then `""` at end of stream, on every later call (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `328_socket_read_some_n_smaller_than_available` | `read_some(n)` with fewer bytes wanted than available returns `n` bytes, and the next calls return the rest in order (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `329_socket_read_some_after_readline` | bytes that `readline` left unread are returned first by `read_some`, and bytes `read_some` took are not returned again (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `330_socket_read_some_then_readline` | `readline` after `read_some` starts at the first byte `read_some` did not take (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `331_socket_read_some_closed_and_half_closed` | `read_some` on a closed Socket raises `SocketClosedError`; after `close_write()` it still reads (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `332_socket_read_some_close_wakes_wait` | `close()` from another task ends a wait in `read_some` with `SocketClosedError` (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `333_socket_read_some_zero_fatal` | `read_some(0)` halts, before any wait (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `334_socket_read_some_negative_fatal` | `read_some(-1)` halts, before any wait (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `335_socket_read_some_fraction_fatal` | `read_some(1.5)` halts, before any wait (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `336_socket_read_some_string_fatal` | `read_some` with a String count halts, before any wait (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `337_socket_read_some_nil_fatal` | `read_some(nil)` halts, before any wait (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `338_socket_read_some_too_large_fatal` | `read_some(2147483648)` halts, before any wait (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `339_socket_read_some_no_argument_fatal` | `read_some()` with no argument halts (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `344_break_continue_out_of_try_in_method_and_task` | `break` and `continue` out of a try body, in a method and in a task; the handler stack stays balanced (spec/04-semantics.md, try Statement; issue #1046) — a spec probe | none (spec probe) |
| `343_continue_out_of_try_body` | `continue` out of a try body in while, for and for-in loops, a try in an if, nested tries, a loop in a catch block and a defer; the compiler emits one POP_HANDLER per leaving path, so a region has several (issue #1046) — a spec probe | none (spec probe) |
| `342_break_out_of_try_body` | `break` out of a try body in the same shapes as 343; JVM and QBE rejected it before the pairing of POP_HANDLER with PUSH_HANDLER followed the path and not the byte order (issue #1046) — a spec probe | none (spec probe) |
| `341_socket_read_some_large_payload` | 200000 bytes written by a peer task come back whole, in order, through `read_some` calls that ask for the missing count; no assumption on the length of one result (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `347_socket_two_readers_buffered_line_then_eof` | two tasks call `readline` on one Socket; the call of the second task raises `BusyError` while the first waits, and the first task then reads both lines, with the end of stream after the last line (spec/04-semantics.md, The Task Machine, Sides; issue #1047, D3 of mission #1058) — a spec probe | none (spec probe) |
| `348_socket_two_readers_buffered_line_open_peer` | the same two readers with a peer that keeps the connection open; the second reader raises `BusyError`, and the second `readline` of the first task finds its line in the buffer and does not wait again (spec/04-semantics.md, The Task Machine, Sides; issue #1047, D3) — a spec probe | none (spec probe) |
| `349_socket_two_readers_late_wake_keeps_buffered_line` | the second reader raises `BusyError`; the first task computes while more bytes arrive and still gets the line it left in the buffer, then the new line (spec/04-semantics.md, The Task Machine, Sides; issue #1047, D3) — a spec probe | none (spec probe) |
| `350_socket_three_readers_chunks` | one `read_some(2)` call waits; a second `read_some(2)` and a `read_bytes(2)` from other tasks raise `BusyError`; the waiting task then reads "abcdef" in pieces of one or two bytes (spec/04-semantics.md, The Task Machine, Sides; issue #1047, D3) — a spec probe | none (spec probe) |
| `351_socket_four_readers_large_stream_total` | four tasks read 200000 bytes of one Socket to the end of the stream; a call that finds the side held raises `BusyError`, takes no byte, and the task calls again; the counts add up to the bytes sent (spec/04-semantics.md, The Task Machine, Sides; issue #1047, D3) — a spec probe | none (spec probe) |
| `352_socket_second_reader_busy` | a task calls `readline` while the call of another task waits on the read side of the same Socket: it raises a catchable `BusyError` and reads nothing (spec/04-semantics.md, The Task Machine, Sides, rule 2; D3 of mission #1058) — a spec probe | none (spec probe) |
| `353_socket_second_writer_busy` | a task calls `writeline` while a `write` of another task waits for room on the same Socket: it raises `BusyError` and writes nothing (Sides, rule 2; D3) — a spec probe | none (spec probe) |
| `354_server_second_acceptor_busy` | a task calls `accept` while the `accept` of another task waits on the same Server: it raises `BusyError` and takes no connection (Sides, rule 2; D3) — a spec probe | none (spec probe) |
| `355_socket_reader_and_writer_tasks` | one task waits in `readline` and another waits in `write` on the same Socket: neither raises, because they hold the two sides (Sides, rule 3; D3) — a spec probe | none (spec probe) |
| `356_socket_close_frees_held_side` | a close by another task ends the wait of the call that holds the read side with `SocketClosedError`; the close raises nothing, and a later call raises `SocketClosedError`, not `BusyError` (Sides, rule 4; D3) — a spec probe | none (spec probe) |
| `357_socket_buffered_bytes_still_busy` | a `read_some(1)` on a held read side raises `BusyError` also when a byte is in the buffer of the Socket, and the waiting `readline` gets every byte (Sides, rule 2; D3) — a spec probe | none (spec probe) |
| `358_socket_side_held_while_task_ready` | two waits end together and join in the order of their waits; the first task to run calls `read_some` on the side that the second task holds while it is ready: `BusyError`, and the holder gets its line; an implementation that frees a side at the end of its wait fails (Sides, rule 1; D3; the shape of issue #1054) — a spec probe | none (spec probe) |
| `359_socket_call_that_does_not_wait_holds_nothing` | two tasks read one Socket in turn with calls that do not wait: neither raises, because a call that does not wait holds no side (Sides, rule 1; D3) — a spec probe | none (spec probe) |
| `360_socket_busy_while_buffered_line_waits` | the program of issue #1054: task A computes while the bytes of waiting task B arrive, then calls `readline` and raises `BusyError`; B gets its line (Sides; D3) — a spec probe | none (spec probe) |
| `361_closed_side_wins_over_held_side` | after a close by another task, a `readline` and an `accept` on the closed values raise `SocketClosedError`, not `BusyError`, while the woken calls still hold their sides; the woken calls then raise `SocketClosedError` (spec/04-semantics.md, The Task Machine, Sides, rule 6; D3) — a spec probe | none (spec probe) |
| `362_busy_in_context_where_task_cannot_suspend` | a `read_some` inside `__str__`, where the task cannot suspend, on a side that another task holds raises `BusyError` and takes no byte (Contexts where a task cannot suspend; Sides, rules 2 and 5; D3) — a spec probe | none (spec probe) |
| `363_close_ends_wait_at_the_close` | a close by a task of the same worker ends the wait at the close: the woken reader joins the run queue before the closer, which yields after the close (The Task Machine; spec/05-stdlib.md, Socket methods) — a spec probe | none (spec probe) |
| `364_close_write_keeps_reader_waiting` | a `close_write()` by another task does not end the wait of a reader: the reader keeps waiting and gets the line of the peer (Sides, rule 4; spec/05-stdlib.md, `s.close_write()`) — a spec probe | none (spec probe) |
| `365_close_write_ends_writer_wait` | a `close_write()` by another task ends the wait of a writer of a large string, which raises `SocketClosedError`, and the woken writer joins the run queue at the close, before the closer that yields (Sides, rule 4; spec/05-stdlib.md, `s.close_write()`) — a spec probe | none (spec probe) |
| `366_socket_then_limits_and_sleeps_seen_together` | a Socket wait, two receive limits and a sleep that a worker sees end at one point join the run queue in order: the Socket wait first, then the limits and the sleep as one group in deadline order, so a receive limit comes before a sleep with a later deadline that began to wait first (Scheduling; the hazard of the extra step of a relay, `docs/decisions/concurrency-semantics-grounding.md`, D2) — a spec probe | none (spec probe) |
| `367_dead_code_after_suspend_points` | dead code after a `return`, a `throw`, a `break` or a `continue`, in a function and at the top level, holds each form that can suspend a task or a coroutine (a `yield`, each `task.receive` form, `task.spawn`, a resume, a `defer` call, a `match`, a dead `try`): the program compiles and runs, and no dead form runs (spec/README.md, Conformance; a suspend point that the analysis does not reach gets no resume state, `docs/decisions/concurrency-semantics-grounding.md`, the class "The suspend points are chosen by syntax"; issue #1048) — a spec probe | none (spec probe) |
| `368_closed_write_side_wins_over_held_side` | after a `close_write()` and a `close()` by another task, a `write` and a `writeline` on the closed write sides raise `SocketClosedError`, not `BusyError`, while the woken writers still hold their sides; the woken writers then raise `SocketClosedError` (spec/04-semantics.md, The Task Machine, Sides, rule 6, on the write side; D3; issue #1080) — a spec probe | none (spec probe) |
| `369_unselected_message_then_passed_limit_joins_the_back` | a `receive_where_within` whose message is not selected after its limit passed while its task was ready makes the `receive` move again, and the `limit` move puts it behind a task that got its message by a send on the same worker: `c: go` comes first (spec/04-semantics.md, The Task Machine; `task.receive_within`, rule 4; the review of PR #1088) — a spec probe | none (spec probe) |
| `370_passed_limit_where_task_cannot_suspend` | a `receive_where_within` in a `__str__`, where the task cannot suspend, whose `want` selects nothing and outlasts the limit raises `YieldAcrossNativeError`, not `TimeoutError`, and the message stays (spec/04-semantics.md, `task.receive_within`, rules 4 and 6; the review of PR #1088) — a spec probe | none (spec probe) |
| `371_underscore_class_at_binding` | a `_` followed by `{` is a class pattern head, not the wildcard, so a class named `_` is the structural sub-pattern of an `@`-binding and the arm binds the whole subject and the named field (spec/02-syntax.md, armPat and subPat; issue #762) — a spec probe | none (spec probe) |
| `372_underscore_ctor_at_binding` | a constructor named `_`: after `E.`, `_` is a constructor name, and a `_` followed by `(` or `{` is a pattern head, so `p @ E._`, `p @ E._(y)` and `p @ E._{x}` are structural sub-patterns; a `_` followed by none of `(`, `{` and `.` is the wildcard. (spec/02-syntax.md, armPat and subPat; issue #762) — a spec probe | none (spec probe) |
| `373_underscore_bare_at_rejected` | a bare `_` stays the wildcard even when a class and a constructor named `_` are declared earlier in the source, so it is not an `@`-binding sub-pattern (spec/02-syntax.md, armPat and subPat; spec/04-semantics.md, @-bindings; issue #762) — a spec probe | none (spec probe) |
| `374_net_host_that_names_no_address` | a host name that the resolver refuses, and the empty name, raise a catchable `NetworkError` from `listen`, `connect` and `connect_within` (spec/05-stdlib.md, `connect`, `connect_within`, `listen`; issue #1049). The empty name is the discriminating case: a JVM resolves it to the loopback address, so a listener in the probe makes a backend that binds or connects it print `no error`. Its second part names each spelling that the C library and a JVM answer differently (`*`, `0x7f000001` and the octal `0177.0.0.1` on the C library; `[::1]`, `[::ffff:127.0.0.1]`, `[::]` and `::1%lo` on the JVM) and binds no answer of the resolver, because which spellings resolve, the address each names, and the order of the addresses are implementation-defined (spec/README.md, Conformance, Host-name resolution, item 8; issue #1095): each call either succeeds or raises the catchable `NetworkError`, and a backend that fails another way prints a line. The octal spelling names 127.0.0.1 on the C library and 177.0.0.1 on a JVM, so the probe checks `listen` and `connect_within` for it and not a plain `connect`: on the JVM that address does not answer, so the call waits for the operating system's limit on a connection attempt (136 s measured), which spec/05-stdlib.md does not bind and Speed covers | none (spec probe) |
| `375_underscore_enum_ctor_pattern` | an enum named `_` in a constructor pattern: `_.A(y)`, `p @ _.A(y)` and `p @ _.A` (the tag-only form), and the named-field form `_.A{x}` each test or bind the way the spec states, and a bare `_` stays the wildcard while that enum is declared (spec/02-syntax.md, ctorPat and armPat; issue #1076) — a spec probe | none (spec probe) |
| `380_receive_message_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the mailbox of `t` holds a message before `t` runs, so `task.receive()` returns it at once (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `381_receive_within_message_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the mailbox of `t` holds a message before `t` runs, so `task.receive_within(3)` returns it at once (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `382_receive_where_selected_message_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the mailbox of `t` holds a message that `want` selects, behind one that it does not select,
 so `task.receive_where(want)` returns the selected message at once (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `383_receive_where_within_selected_message_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the mailbox of `t` holds a message that `want` selects, behind one that it does not select,
 so `task.receive_where_within(want, 3)` returns the selected message at once (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `384_sleep_zero_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: `sleep(0)` returns at once: the wait is over at the call (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `385_read_some_bytes_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: `t` takes one byte of two in `read_some(1)`. The second `read_some(1)` finds the other byte held (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `386_read_bytes_bytes_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: `t` takes two bytes of four in `read_bytes(2)`. The second `read_bytes(2)` finds the other two held (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `387_readline_line_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: `t` takes one line of two in `readline()`. The second `readline()` finds the other line held (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `388_read_end_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the peer writes two bytes and closes. `t` takes one byte in `read_some(1)`. `read()` finds
 the other byte held and the close of the peer already in (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `389_readlines_end_held_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the peer writes two lines and closes. `t` takes one line in `readline()`. `readlines()` finds
 the other line held and the close of the peer already in (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `390_write_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: `write` of a short text returns at once: the connection has room (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `391_writeline_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: `writeline` of a short text returns at once: the connection has room (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `392_accept_pending_connection_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: a peer has connected before `t` calls `accept()`, so the call returns the connection at once.
 The connect of a client on the local host returns after the connection is in the queue of the Server (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `393_read_closed_side_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the read side is closed before the call, so `readline()` raises at once (Sides, rule 6) (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `394_write_closed_side_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the write side is closed before the call, so `write` raises at once (Sides, rule 6) (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `395_accept_closed_server_does_not_suspend` | invariant I2 of `docs/decisions/concurrency-invariant-probes.md`: the Server is closed before the call, so `accept()` raises at once (Sides, rule 6) (spec/04-semantics.md, Suspend Points; issue #1099) — a spec probe | none (spec probe) |
| `400_socket_call_that_waits_again_keeps_its_place` | invariant I3 of `docs/decisions/concurrency-invariant-probes.md`: three readers whose `readline()` takes a part of a line and waits again come before a later reader whose first wait ended at the same point, in their own order, because a call keeps the place of its first wait (spec/04-semantics.md, Scheduling; issue #950) — a spec probe | none (spec probe) |
| `401_socket_new_call_takes_a_new_place` | invariant I3 of `docs/decisions/concurrency-invariant-probes.md`: the second `readline()` of three tasks begins to wait after the first `readline()` of three other tasks, so those come first when all six waits end at one point: a new call takes a new place (spec/04-semantics.md, Scheduling; issue #996) — a spec probe | none (spec probe) |
| `402_receive_that_waits_again_keeps_its_limit` | invariant I3 of `docs/decisions/concurrency-invariant-probes.md`: a `receive_where_within` that tested a message it did not select and waits again keeps its limit, so its limit comes before the later limit of a `receive_within` when the worker sees both at one point (spec/04-semantics.md, The Task Machine, the `receive` move; `task.receive_within`, rule 4) — a spec probe | none (spec probe) |
| `420_task_state_mailbox` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: two tasks wait in `task.receive_where` on empty mailboxes, and the selected message is at index 0 of one mailbox and at index 1 of the other: each task takes its own selected message and then its own skipped one, so a scan position that the tasks share, or a message in the wrong mailbox, fails (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `421_task_state_current_task` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: after a suspension, `task.self()` of each of two tasks is the handle of that task, with the tasks woken in the reverse order of their suspensions (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `422_task_state_call_frames` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: two tasks recurse to different depths and wait at the bottom: each sums the locals of its own frames when woken (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `423_task_state_deferred_calls` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: two tasks defer calls and wait: the deferred calls of each task run when that task's frame ends, not before and not in the other task (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `424_task_state_handlers` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: two tasks wait inside a `try` and then throw a value of their own: each reaches its own handler (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `425_task_state_current_coroutine` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: two tasks each resume a coroutine that waits in `task.receive()`: both coroutines have the status `running`, a resume of either raises `RunningCoroutineError`, and each return goes to the task that resumed it (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `426_task_state_contexts` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: a receive in a `__str__` of one task raises `YieldAcrossNativeError` and leaves the context, and the task and another receiving task then wait and wake as usual (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `427_task_state_overflow_unwind` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: each of two tasks catches a `StackOverflowError`, suspends, and catches a second one after it runs again; the part of the row that a program can see, because no task suspends in an unwind (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `428_task_state_waiting_call` | invariant I1 of `docs/decisions/concurrency-invariant-probes.md`: two tasks wait in `task.receive_within` with different limits: only the task whose limit ended gets `TimeoutError`, and each then gets only its own message (spec/04-semantics.md, The Task Machine, the table of task-owned state; issue #1101) — a spec probe | none (spec probe) |
| `451_ended_wait_is_seen_while_tasks_are_ready` | a worker whose run queue is never empty still wakes a task parked in `Socket.readline` when the line arrives, so the wake is not deferred until the queue is empty (spec/04-semantics.md, Scheduling; issue #1131) — a spec probe | none (spec probe) |
| `452_worker_message_seen_while_tasks_are_ready` | a worker whose run queue is never empty still sees a message that a task of another worker sends, so a busy program does not wait for its queue to empty before it takes one (spec/04-semantics.md, Scheduling; issue #1187) — a spec probe | none (spec probe) |
| `429_task_switch_keeps_open_upvalues` | two tasks each make a closure over a local of their own frame and wait while the local is open: after the switch each changes its own local through the closure and reads it through the frame (spec/04-semantics.md, The Task Machine, the table of task-owned state) | none (spec probe) |
| `440_integer_arg_chr` | `chr` accepts an Int as it accepts an integer-valued Number, and a fractional Number still halts (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `441_integer_arg_connect_port` | `connect` accepts an Int port, the form `int(l.port())` makes, and a fractional port still halts before any connection attempt (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `442_integer_arg_listen_port` | `listen` accepts an Int port, so `0i` binds a free port, and a fractional port still halts (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `443_integer_arg_socket_read_bytes` | `read_bytes` accepts an Int count, and a fractional count still halts (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `444_integer_arg_socket_read_some` | `read_some` accepts an Int count with the bound the spec binds, and a fractional count still halts (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `445_integer_arg_process_read_bytes` | `Process.read_bytes` accepts an Int count, and a fractional count still halts (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `446_integer_arg_process_err_read_bytes` | `Process.err_read_bytes` accepts an Int count, and a fractional count still halts (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `447_exit_int_code` | `exit` accepts an Int code, which ends the program with that code as a Number code does (spec/05-stdlib.md, exit; issue #1135) — a spec probe | none (spec probe) |
| `448_exit_number_code_truncates` | a Number exit code is truncated toward zero, so `exit(3.7)` ends with code 3 (spec/05-stdlib.md, exit; issue #1135) — a spec probe | none (spec probe) |
| `449_exit_int_code_too_large` | an Int exit code above the signed 32-bit range is a runtime error, not a code (spec/05-stdlib.md, exit; issue #1135) — a spec probe | none (spec probe) |
| `450_integer_arg_connect_within_port` | `connect_within` accepts an Int port while its limit stays a Number, and a fractional port still halts before the limit (spec/05-stdlib.md, Integer arguments; issue #1135) — a spec probe | none (spec probe) |
| `451_match_after_catch_break` | a `break` or `continue` in a `catch` block pops the loop locals only on the path that leaves the loop; a later `match` must still put its result slot above those locals, in a `while` and a `for`-in loop and with a captured loop local (issue #1183) — a spec probe | P1 |
| `453_integer_bit_functions` | `integer.popcount`, `clz`, `ctz`, `rotl`, `rotr`, and `popcount_bytes`, with edge values, every rotate count class, and byte ranges below, at, and above 8 bytes (spec/05-stdlib.md, integer; issues #886 and #1214) — a spec probe | none (spec probe) |
| `454_integer_fault_popcount_not_int` | `integer.popcount` with a Number argument is a halting fault | none (spec probe) |
| `455_integer_fault_clz_not_int` | `integer.clz` with a Number argument is a halting fault | none (spec probe) |
| `456_integer_fault_ctz_not_int` | `integer.ctz` with a Number argument is a halting fault | none (spec probe) |
| `457_integer_fault_rotl_not_int` | `integer.rotl` with a Number argument is a halting fault | none (spec probe) |
| `458_integer_fault_rotr_not_int` | `integer.rotr` with a Number argument is a halting fault | none (spec probe) |
| `459_integer_fault_popcount_bytes_not_int` | `integer.popcount_bytes` with an Int first argument is a halting fault | none (spec probe) |
| `460_integer_fault_rotl_count` | `integer.rotl` with a count of 64 is a halting fault | none (spec probe) |
| `461_integer_fault_rotr_count` | `integer.rotr` with a negative count is a halting fault | none (spec probe) |
| `462_integer_fault_popcount_bytes_range` | `integer.popcount_bytes` with an end beyond the String is a halting fault | none (spec probe) |
| `463_integer_fault_rotl_count_negative` | `integer.rotl` with a negative count is a halting fault | none (spec probe) |
| `464_integer_fault_rotr_count_above` | `integer.rotr` with a count of 64 is a halting fault | none (spec probe) |
| `465_integer_fault_popcount_bytes_start_negative` | `integer.popcount_bytes` with a negative start is a halting fault | none (spec probe) |
| `466_integer_fault_popcount_bytes_start_above_end` | `integer.popcount_bytes` with a start above the end is a halting fault | none (spec probe) |
| `467_integer_fault_popcount_bytes_start_above_length` | `integer.popcount_bytes` with a start above the length of the String is a halting fault | none (spec probe) |
| `468_integer_fault_popcount_bytes_end_number` | `integer.popcount_bytes` with a Number end is a halting fault | none (spec probe) |
| `430_mkdir_empty_path` | an empty path names no directory, in both forms of `mkdir`, so the call raises the catchable `DirectoryError` on every consumer; the JVM's own resolver makes the empty path the working directory, so a JVM-side backend that passes the String through creates something and raises nothing (spec/05-stdlib.md, mkdir; issue #1147) — a spec probe | none (spec probe) |
| `431_mkdir_nul_path` | a path that holds a NUL byte halts in both forms of `mkdir`; a consumer that passes the String to its host unchanged makes a shorter directory instead, because the C library reads the path only up to the NUL (spec/05-stdlib.md, mkdir; issue #1147) — a spec probe | none (spec probe) |
| `453_nul_path_exists` | a path that holds a NUL byte halts in `exists`; a consumer that passes the String to its host unchanged answers for the shorter path instead (spec/05-stdlib.md, Strings the host reads; issue #1158) — a spec probe | none (spec probe) |
| `454_nul_path_is_dir` | a path that holds a NUL byte halts in `is_dir` (spec/05-stdlib.md, Strings the host reads; issue #1158) — a spec probe | none (spec probe) |
| `455_nul_path_is_file` | a path that holds a NUL byte halts in `is_file` (spec/05-stdlib.md, Strings the host reads; issue #1158) — a spec probe | none (spec probe) |
| `456_nul_path_stat` | a path that holds a NUL byte halts in `stat`, rather than answering `nil` for the shorter path a host reads (spec/05-stdlib.md, Strings the host reads; issue #1158) — a spec probe | none (spec probe) |
| `457_nul_path_open` | a path that holds a NUL byte halts in `open` in mode `"w"`, rather than creating and truncating the shorter file a host reads (spec/05-stdlib.md, Strings the host reads; issue #1158) — a spec probe | none (spec probe) |
| `469_nul_env_name` | a name that holds a NUL byte halts in `env`, rather than returning another variable's value, which is what `getenv` reads (spec/05-stdlib.md, Strings the host reads; issue #1217) — a spec probe | none (spec probe) |
| `470_nul_spawn_program` | a program that holds a NUL byte halts in `spawn`, rather than starting the shorter program `execvp` reads (spec/05-stdlib.md, Strings the host reads; issue #1217) — a spec probe | none (spec probe) |
| `471_nul_run_program` | a program that holds a NUL byte halts in `run` (spec/05-stdlib.md, Strings the host reads; issue #1217) — a spec probe | none (spec probe) |
| `472_nul_connect_host` | a host that holds a NUL byte halts in `connect`, rather than resolving the shorter name `getaddrinfo` reads (spec/05-stdlib.md, Strings the host reads; issue #1217) — a spec probe | none (spec probe) |
| `473_nul_connect_within_host` | a host that holds a NUL byte halts in `connect_within` (spec/05-stdlib.md, Strings the host reads; issue #1217) — a spec probe | none (spec probe) |
| `474_nul_listen_host` | a host that holds a NUL byte halts in `listen`, before a socket binds (spec/05-stdlib.md, Strings the host reads; issue #1217) — a spec probe | none (spec probe) |
| `475_empty_path_metadata` | an empty path names no file, so `exists`, `is_dir`, and `is_file` are `false` and `stat` is `nil`; a consumer that resolves the empty path to the working directory answers for that instead (spec/05-stdlib.md, Strings the host reads; issue #1220) — a spec probe | none (spec probe) |
| `476_empty_path_open` | an empty path names no file, so `open` raises the runtime error its section gives for a file it cannot open (spec/05-stdlib.md, Strings the host reads; issue #1220) — a spec probe | none (spec probe) |
| `477_empty_path_open_read` | an empty path names no file, so `open` in mode `"r"` raises the runtime error for a file it cannot open, rather than opening the working directory (spec/05-stdlib.md, Strings the host reads; issue #1157) — a spec probe | none (spec probe) |
| `479_file_flush_visible_while_open` | `flush()` gives a File's written bytes to the operating system, so a second `open()` on the same path sees them while the first handle stays open; a second `flush()` carries later writes, and a flush on a File opened for reading only does nothing, with reading continuing from where it was (spec/05-stdlib.md, File methods, `f.flush()`; issue #1190) — a spec probe | none (spec probe) |
| `480_file_flush_closed` | `flush()` on a closed File is a runtime error, as every File method but `close()` is (spec/05-stdlib.md, File methods; issue #1190) — a spec probe | none (spec probe) |
| `481_file_readline_pipe` | a read continues where the last read on that File stopped, also on a path that cannot seek: two `readline` calls on `/dev/stdin`, a pipe, then `read()` for the rest (spec/05-stdlib.md, File methods; issue #1239) — a spec probe | none (spec probe) |
| `482_zero_map_keys` | `-0` and `0` are one map key, as Number keys and as the `__hash__` results of Instance keys: each lookup, and each write that must find the existing key, uses the zero that is not stored, and no lookup comes after a write that could change the stored zero (spec/03-types.md, Map; issue #1287) — a spec probe | none (spec probe) |
| `bootstrap-only/file_readline_keeps_lines` | the bootstrap interpreter reads lines one by one from a File it opens itself: its File value is its host's File, which keeps the bytes a block read took past the line it returned (spec/05-stdlib.md, File methods; issue #1239). It stands in for probe 481, which the bootstrap cannot run because its wrapper feeds the program's source through standard input — a spec probe that only the bootstrap gate runs | none (spec probe) |
| `340_socket_read_some_two_arguments_fatal` | `read_some` with two arguments halts (spec/05-stdlib.md, Socket; issue #938) — a spec probe | none (spec probe) |
| `321_selective_receive_two_channel_ends` | a task takes the credits and the items of two channel ends out of one mailbox, with nothing lost or reordered (issue #632) — a spec probe | none (spec probe) |
| `322_receive_where_sees_the_mailbox` | `task.pending()` in `want` counts the whole mailbox, and a message that `want` sends to its own task is tested in the same call — a spec probe | none (spec probe) |
| `bootstrap-only/suspends_call_blocks_worker_where_task_cannot_suspend` | a call of class suspends blocks the worker, and does not suspend its task, in a deferred call and in the `__str__` that `print` calls (spec/05-stdlib.md, Blocking calls). A process outside the program ends each wait, so the output tells a blocked worker from a waiting task. The native VM gives the same output; the probe is in `bootstrap-only/` because the other backends do not run it | none (spec probe) |
| `bootstrap-only/cpu_bound_work_blocks_all_workers` | the bootstrap interpreter runs every worker on one host thread, so a task that computes without a suspend point also stops every task of every other worker (spec/README.md, Conformance, Parallel workers); probes 95 and 96 do not bind the bootstrap, and this probe checks the bootstrap's own choice in their place — a spec probe that only the bootstrap gate runs | none (spec probe) |
| `bootstrap-only/stdout_no_trailing_newline` | the last bytes that a program writes to stdout have no newline after them: the bootstrap wrapper must pass them on (issue #634), also when the interpreter runs on the JVM backend (issue #654); `check_spec_probes.py` and the CI NUL-probe steps run it, and the JVM and QBE bootstrap-wrapper gates run it too. It stays in `bootstrap-only/` because it pins the wrapper's stdout filter, not backend semantics | none (parity gate) |
| `bootstrap-only/stdout_carriage_return` | a program prints a carriage return (byte 13) and the bootstrap wrapper passes it on (issue #656); `tools/diff_runtimes.py` and `check_spec_probes.py` read stdout in text mode, which turns each CR into a newline, so `tools/check_cr_bytes.py` compares the raw stdout bytes with native; CI runs it in the bootstrap step "NUL probes". It has no STATUS line, because a CHECK line cannot hold a CR byte | none (parity gate) |
| `bootstrap-only/stdout_carriage_return_before_newline` | a program prints a carriage return (byte 13) directly before a newline (issue #701): text mode turns CR LF into one newline, so a wrapper that drops that CR passes the text-mode gates and only `tools/check_cr_bytes.py`, which compares the raw stdout bytes with native, catches it; CI runs it in the bootstrap step "NUL probes". It has no STATUS line, because a CHECK line cannot hold a CR byte | none (parity gate) |
| `48_file_visible_after_close` | a File's write-close-reopen cycle: once `close()` returns, a fresh `open()` on the same path sees everything the closed handle wrote (`spec/05-stdlib.md`, File section) — pins the after-close half of the visibility guarantee, not the buffered-before-close half, which is implementation-defined and allowed to differ | none (parity gate) |
| `55_for_in_map_net_zero` | an erase plus an insert in one `for`-in body restores the net size, so a size check misses it — the structural version check must still fail on every backend, with empty stdout (issue #362) — an `error_probes` entry | none (error-parity gate) |
| `jvm-only/61_operator_overload` | operator overloading (issue #472): every T1 dunder method (`__add__ __sub__ __mul__ __div__ __mod__ __neg__ __lt__ __gt__ __eq__ __contains__ __call__`), the Wave-2 methods (`__index_get__ __index_set__ __len__ __iter__`), and the deferred `__slice__` dispatch on an Instance; `!=`/`<=`/`>=` derive from `__eq__`/`__gt__`/`__lt__`, and the built-in List/String/Map/Number paths stay unchanged. Also the reflected methods (issue #508): a built-in left operand defers to the right operand's `__radd__ __rsub__ __rmul__ __rdiv__ __rmod__ __rlt__ __rgt__` or `__eq__`, with `<=`/`>=` deriving from the reflected `__rgt__`/`__rlt__` — named directly by both check scripts, see the note below the table | P6 |
| `jvm-only/known-divergence/52_fat_frame_stack_divergence` | native's value-stack ceiling only: a frame with 20 locals, recursed 900 deep, overflows `src/vm.h` `STACK_MAX` (16384 slots) while the call chain stays under `FRAMES_MAX` (1024); native fails, but the JVM backend mirrors only `FRAMES_MAX` (`runtime/jvm/src/lox/LoxClosure.java`) and runs it to completion — a known divergence, named directly by `tools/check_jvm_probes.sh` (issue #492), see the note below the table | P5, P6 |
| `V1_fresh_cell` | body-local captured in a loop → **fresh cell/iter** → prints `0 1 2` | P4 |
| `V2_shared` | mutable shared upvalue → prints `2` | P4 |
| `V3_loopvar` | loop var captured directly → **one shared cell** → prints `3 3 3` | P4 |
| `V4_mutate_through_upvalue` | `set` writes a shared cell, `get` reads it back → prints `7 9` | P4 |
| `V5_self_recursive_closure` | a local `fun` captures its own slot (direct recursion) → prints `120` | P4 |
| `V6_self_recursive_closure_in_loop` | self-recursive local `fun`, fresh cell per loop trip → prints `12` | P4 |
| `48_try_catch_instance_undefined_property_fatal` | an undefined property read on an ordinary Instance is fatal, not caught, even with a live `try` (issue #253) | none (error-parity gate) |
| `49_try_catch_map_undefined_property_fatal` | an undefined property read on a Map is fatal even with a live `try` (issue #253) | none (error-parity gate) |
| `50_try_catch_non_instance_get_property_fatal` | `GET_PROPERTY` on a non-Instance receiver is fatal even with a live `try` (issue #253) | none (error-parity gate) |
| `51_try_catch_non_instance_set_property_fatal` | `SET_PROPERTY` on a non-Instance receiver is fatal even with a live `try` (issue #253) | none (error-parity gate) |
| `56_file_nul` | `File.read`/`readline`/`readlines` return the full binary content when it holds NUL bytes (issue #401); CI names it in the same bootstrap step "NUL probes" (issue #634) and in the JVM and QBE bootstrap-wrapper gates (issue #654) | none (parity gate) |
| `56_file_read` | `File.read()` with arity 0 exists on every consumer, the bootstrap included (issue #378) | none (parity gate) |
| `56_math_constants` | `math.inf` and `math.nan` are Numbers with the native values, not a native-fn value (issue #329) | none (parity gate) |
| `57_defer_arity_fatal_fast_path` | the wrong-argument-count fatal fast path skips every pending `defer` when no `try` is live — empty stdout, no `defer-g` (issue #319); CI names it in the bootstrap step "fatal fast path probes" (issue #636) | none (error-parity gate) |
| `58_defer_overflow_fatal_fast_path` | the call-stack-overflow fatal fast path skips every pending `defer` when no `try` is live — empty stdout (issue #319); CI names it in the bootstrap step "fatal fast path probes" (issue #636) | none (error-parity gate) |
| `59_return_out_of_try_leak` | a `return` out of a still-open `try` must not leak the JVM handler-liveness counter, or a later unrelated arity fault looks catchable (issue #319); CI names it in the bootstrap step "fatal fast path probes" (issue #636) | none (error-parity gate) |
| `60_throw_ends_try_binding` | a `throw` unwinds past try-body locals without `endScope`, so the unwinding side ends their bindings itself (issue #386) | P1, P4 |
| `63_ord_chr_string_order` | `ord()`/`chr()` byte conversion and String byte ordering on every backend (issue #507) | none (parity gate) |
| `defer_runs_before_caught_throw_propagates` | a deferred call runs when its own function exits by `throw`, before the fault propagates to the caller's `catch` (`spec/04-semantics.md`) | none (parity gate) |
| `defer_runs_on_normal_return` | a deferred call runs at the right point on an ordinary `return`, and its return value does not change the already-computed result | none (parity gate) |
| `defer_super_method` | `defer super.m(...)` defers a call to the superclass method; the arguments evaluate at the `defer`, the call at function exit (`spec/02-syntax.md`, `deferStmt`) | none (parity gate) |
| `jvm-only/fault_defer_class_construction_fatal` | a `defer`red class construction is fatal, not delivered to any `catchBlock` | none (error-parity gate) |
| `jvm-only/fault_defer_noncallable_value_fatal` | a `defer`red non-callable value is fatal, not delivered to any `catchBlock` | none (error-parity gate) |
| `jvm-only/fault_enum_index_fractional_fatal` | an enum payload read with a fractional index is fatal, not a catchable Error | none (error-parity gate) |
| `jvm-only/fault_enum_index_range_fatal` | an enum payload read out of range is fatal, through `RAISE_ERROR`, not a catchable Error | none (error-parity gate) |
| `jvm-only/fault_enum_index_type_fatal` | an enum payload read with a non-Number index is fatal | none (error-parity gate) |
| `jvm-only/fault_invoke_field_not_callable_fatal` | `INVOKE` on a non-callable field is fatal | none (error-parity gate) |
| `jvm-only/fault_invoke_method_not_found_fatal` | `INVOKE` of a missing method is fatal | none (error-parity gate) |
| `jvm-only/fault_reflect_callmethod_on_error_fatal` | `callMethod` on a caught Error (a `LoxInstance` under the hood) is fatal | none (error-parity gate) |
| `jvm-only/fault_reflect_fields_on_error_fatal` | `fields` on a caught Error is fatal | none (error-parity gate) |
| `jvm-only/fault_reflect_getfield_on_error_fatal` | `getField` on a caught Error is fatal | none (error-parity gate) |
| `jvm-only/fault_reflect_hasfield_on_error_fatal` | `hasField` on a caught Error is fatal | none (error-parity gate) |
| `jvm-only/fault_reflect_setfield_on_error_fatal` | `setField` on a caught Error is fatal | none (error-parity gate) |
| `jvm-only/fault_set_index_string_fatal` | `SET_INDEX` on a String is fatal | none (error-parity gate) |
| `jvm-only/fault_set_property_on_error_fatal` | `SET_PROPERTY` on a caught Error is fatal | none (error-parity gate) |
| `jvm-only/fault_slice_non_sliceable_fatal` | a slice on an Instance with no `__slice__` is fatal, a raw `LoxError`, not a catchable Error | none (error-parity gate) |
| `jvm-only/fault_stringify_too_deep_in_try` | the stringify depth guard is fatal even inside a live `try` (the Halting Faults section) | none (error-parity gate) |
| `jvm-only/fault_stringify_too_deep_print` | a self-referential list printed 300 deep trips the stringify depth guard at `print` | none (error-parity gate) |
| `jvm-only/try_catch_enum_ctor_arity_message` | an enum constructor called with the wrong arity is catchable; `kind` and `message` match native | none (parity gate) |
| `jvm-only/try_catch_error_property_read_still_works` | a caught Error's `kind` and `message` fields stay readable through `GET_PROPERTY` | none (parity gate) |
| `jvm-only/try_catch_invoke_on_error_invalid_receiver` | `INVOKE` on a caught Error with an invalid receiver is itself catchable, with the matching `kind`/`message` | none (parity gate) |
| `jvm-only/try_catch_set_index_not_indexable` | `SET_INDEX` on a non-indexable value is catchable, with the matching `kind`/`message` | none (parity gate) |
| `jvm-only/try_catch_undefined_variable_set_message` | assigning to an undefined variable is catchable, with the matching `kind`/`message` | none (parity gate) |
| `qbe-only/deep_recursion` | every compiled Lox call is a real C call (`rt_call` → `Runtime::call` → the callee's own `call`), so QBE's C-stack depth must match native's frame-count ceiling for plain recursion | P5, P6 |
| `qbe-only/deep_recursion_wide` | the per-function `STACK_MAX` check (`emitStackCheck`), not the pre-existing `FRAMES_MAX` guard: a wide frame overflows the value stack before the call chain is deep | P5, P6 |
| `qbe-only/fib` | naive recursive Fibonacci: the `CALL`/`RETURN` round-trip with no closures | P5 |
| `qbe-only/s8_promotion_across_call` | a promoted local reassigned a fresh list each iteration must spill to its slot before an allocating call, or `LOXPP_STRESS_GC=1` frees it (issue #461) | none (QBE-only gate) |
| `qbe-only/s8_promotion_after_catch` | a promoted loop variable survives a catch: the catch entry reloads it from its stack cell, and the back edge carries the reloaded value on (issue #1052) | none (QBE-only gate) |
| `qbe-only/s8_promotion_collapsed_giveup` | a later merge contradicts a collapse and the slot is left in its stack cell at the second loop's inner header, so the second loop's two decrements read `i` from its cell; keeping the collapsed value instead makes every iteration set `i` back to 2 and the loop never ends (issue #1103) | none (QBE-only gate) |
| `qbe-only/s8_promotion_catch_join` | at the join after a `try`, the catch path carries a local and the loop path does not, so the join reads the stack cell and the catch body's write must reach it first (issue #1052) | none (QBE-only gate) |
| `qbe-only/s8_promotion_giveup_loop` | an innermost loop header that gives a slot up reads the cell, and every edge into it must write the cell, including one from a predecessor the dataflow reached after the give-up (issue #1052) | none (QBE-only gate) |
| `qbe-only/s8_promotion_captured` | a local a nested closure captures stays in its stack slot, never promoted, and the closure observes later writes across a GC | none (QBE-only gate) |
| `qbe-only/s8_promotion_loop_exit` | a loop exit reads a local the body writes while a different back edge forwards it; every body edge must write the cell, or the exit returns the value from before the loop (issue #1052) | none (QBE-only gate) |
| `qbe-only/s8_promotion_loop` | a non-captured loop counter and accumulator carried across the back-edge by a phi give the same result under `LOXPP_STRESS_GC=1` | none (QBE-only gate) |
| `qbe-only/s8_promotion_nested_loop` | an outer loop's promoted counter stays promoted at the inner loop's join, so the inner body reads the register and not its stale stack cell (issue #1052) | none (QBE-only gate) |
| `qbe-only/V1_fresh_cell_no_lists` | the `V1_fresh_cell` hazard with no list opcodes (S4): a captured loop-body local needs a fresh cell per iteration, checked through globals instead of a list slot | P4 |
| `qbe-only/V3_loopvar_no_lists` | the `V3_loopvar` hazard with no list opcodes (S4): a closure capturing the loop variable itself shares one open upvalue across every iteration | P4 |

The `66` to `96` probes are **spec probes** for the workers and tasks of
`spec/04-semantics.md`. A spec probe carries a `// STATUS: ok` or
`// STATUS: error` line and one `// CHECK:` line per line of the stdout the
spec defines for it. A probe that ends through `exit(code)` also carries
`// EXIT: <code>`, and a probe that fails by hanging carries
`// TIMEOUT: <seconds>`. The time limit, on that line or on the tool's
`--timeout`, is a finite number of seconds greater than zero and at most a
day; any other value is a usage error, so a typo cannot run for the default.
A probe never pins stderr text: every report and
message is implementation-defined (`spec/README.md`, Conformance), and
`tools/check_spec_probes.py` rejects a `// STDERR:` line. For a
`STATUS: ok` probe the whole stdout must equal the CHECK lines. For a
`STATUS: error` probe the exit status must be non-zero and the stdout must
start with the CHECK lines: the output before a halt binds, and the deferred
calls of a halt may print more. A probe whose fault is a halting fault puts
no `try` around it, because an implementation may make a halting fault
catchable. `tools/check_spec_probes.py` runs every spec probe of this
directory on one consumer. CI runs it on the native VM, the bootstrap interpreter, the JVM
backend, and the QBE backend. `tools/diff_runtimes.py` compares the JVM, QBE,
and bootstrap runs with native; the bootstrap walk takes only the spec
probes (`--only-spec-probes`), and separate CI steps name `32_string_nul`,
`56_file_nul`, and `bootstrap-only/stdout_no_trailing_newline` for the JVM and
QBE bootstrap wrappers (issue #654).

A consumer that does not pass a probe yet lists it in
`tools/spec-probe-xfail/<consumer>.txt` (for example `native` or `qbe`),
and its gate passes that file with `--xfail`: a listed probe must fail, and a
listed probe that passes fails the gate until its line is deleted.
`tools/diff_runtimes.py` also accepts `--xfail` and `--oracle-xfail` (native's file).
Each differential step that walks this directory passes the consumer's file as
`--xfail` and native's file as `--oracle-xfail`: a probe that both runs fail is
then XFAIL, not a divergence of two wrong outputs. With both, a backend that passes a
probe before native does is not a divergence. That needs the oracle entry: a
consumer entry whose probe the consumer passes while native fails it is a
divergence, because the consumer's line is stale and no entry explains native's
failure. Two more names serve walkers that
are not a consumer's gate: `tooling.txt` for the tooling parser and resolver
tests, and `tree-sitter.txt` for the tree-sitter parse of the corpus in CI. The
C++ tests that compile every probe (`test/corpus.h`) leave out the probes in
`native.txt`.

The probes `260` to `267`, `278` to `282`, and `284` to `286` are the
probes of the rule that a call which waits for the network or for time suspends only its task
(`docs/decisions/blocking-call-suspension.md`). They bind every implementation, the bootstrap
interpreter too (`docs/decisions/concurrency-semantics-grounding.md`, D2), so none of them
carries a `NOT-BINDING` line. The probes `347` to `365` are the probes of the rule of one call
per side of a Socket or a Server (spec/04-semantics.md, The Task Machine, Sides; D3 of the same
decision). A consumer that does not pass one of these probes yet lists it in its file.
These probes make calls on one side of a Socket or a Server from two tasks, so they are not
portable programs (spec/README.md, Conformance). They still bind: each one arranges its tasks
so that the rules of the sides and the moves of the machine decide its output, and its header
names any premise of the local host that it needs.
An absent file is an empty list, so a consumer with no gap needs no
file, and a node that finds a gap creates the file it needs. The spec-probe
steps of `.github/workflows/ci.yml` for native, the bootstrap interpreter, JVM, and QBE already pass
`--xfail tools/spec-probe-xfail/<consumer>.txt`, and so do the differential steps and the gate
scripts that walk this directory (`tools/check_qbe_probes.sh`, `tools/check_qbe_s8_promotion.sh`,
and the `backend` scope of `.pi/extensions/lib/gate-scopes.ts`), so a new file is gated with no
second edit there. A new list file for another consumer needs a reader, and the reader
depends on the consumer. The `tooling` list needs no edit: `test/corpus.h` reads
`tools/spec-probe-xfail/tooling.txt` for the tooling parser and resolver tests. The
`tree-sitter` list needs no edit either: the tree-sitter step of
`.github/workflows/ci.yml` reads `tools/spec-probe-xfail/tree-sitter.txt` when the file exists.
Any other consumer needs two edits: pass `--xfail` in that consumer's CI step, and make the same
change in its scope in `.pi/extensions/lib/gate-scopes.ts`, which copies the CI command text.

The probes `260` to `286` are the spec probes of that rule. Each carries
`// COVERS: suspend-call <call> in <function>`, `// COVERS: suspend-context <slug>`, or
`// COVERS: blocks-call <call> in <function>` lines, which `tools/check_blocking_decision_tables.py`
reads: every call of class `suspends` (the call must sit in the named function of the probe), every context where a task cannot suspend,
and the calls `input`, `run`, and `Process.readline` of class `blocks` must have
a probe. The `Server.accept` and `Socket` probes need a peer, so they take a port
from `listen("127.0.0.1", 0)` and a `TIMEOUT`.

The probes `165` to `242` and `244` to `247` are the spec probes of the Int kind
(`docs/decisions/integer-kind.md`). Each ends with `// COVERS: <set> <id>`
lines. They say which row of which spec table the probe checks. Six scripts
read them: `tools/check_int_operand_table.py`, `check_precedence_table.py`,
`check_operator_protocol_table.py`, `check_int_literal_rejections.py`,
`check_int_fault_rows.py`, and `check_int_edge_rows.py`. A row with no probe
fails its script. Two fault rows hold one fault for each function of the
`integer` module, so their COVERS line names the function
(`// COVERS: fault integer_module_non_int urem`). The script reads the
function names from the member table of the module in `spec/05-stdlib.md`, and
it fails for a function that has no probe of its non-Int fault, or, for `udiv`
and `urem`, of its zero divisor.

The probes `429` to `435` are the spec probes of `spec/05-stdlib.md`, "Integer
arguments": the standard-library parameters that accept an Int as well as an
integer-valued Number. Each carries `// COVERS: integer-arg <row>`, and
`tools/check_integer_arg_rows.py` reads them: a row of that table with no
probe fails, and so does a native stdlib function that reads an integer
argument without a row naming it.

Each native node makes a group of these probes pass: the value layer and the
literals (`165`, `166`, `177` to `184`, and the static-error probes `237` to
`242` and `244`), the operators (`185` to `200`), and the conversions, the `integer`
module, and the indexes (`201` to `236`).
Every one of these probes, except the static-error probes below, uses a form
that no consumer accepts yet, so each is on the expected-failure list of every
consumer until the node of that consumer lands.

A probe of a halting fault starts with a control line: the same function on a
valid argument. Without the control line, a consumer that has no `int`
function would pass the probe, because a call of an unknown name also halts
the program.

The thirteen static-error probes (`167` to `176` and `237` to `239`, each with
a `// STATIC-ERROR` line) are on no list. Every consumer rejects them today,
because it has no Int literal, so they pass for the wrong reason. The twin of
each is a probe that must be accepted, in `165` or `166`, and the twin fails
today. A consumer that rejects every Int literal passes a static-error probe
and fails its twin. A static-error probe is a real check only after its
consumer has Int literals.

Each of these probes starts with `print "ran";`. A static error is found
before any code runs, so a probe with `// STATIC-ERROR` prints nothing:
`tools/check_spec_probes.py` fails it when the stdout is not empty, and
`tools/diff_runtimes.py` reports a divergence when native rejects the program
and the other consumer prints. A consumer that finds the error only when it
runs the program, as the bootstrap interpreter can, prints `ran` and fails.
Without the line, a halt at run time with no output passes both tools.
`tools/check_int_literal_rejections.py` fails a rejected probe that does not
start with such a line.

Four more static-error probes, `240` to `242` and `244`, are the exception to "on no
list". Before the suffix existed, `1in [1, 2]`, `case 1if t`, `1.5in [1.5]`,
and `case 1.5if t` were valid programs, so every consumer runs them and they
fail today. They are on the
lists of the native VM, the JVM backend, the QBE backend, and the bootstrap
interpreter. The JVM and QBE backends use the native front end, so the node
that makes native reject them (N2) deletes their lines from the native, JVM,
and QBE files in one pull request. The bootstrap interpreter has its own
scanner, so N6 deletes its lines. The tree-sitter step of CI leaves the four
probes out for good, because the grammar will reject them, and the tooling list
needs no line.

Three more static-error probes, `245` to `247`, are on no list, and they are
a real check from the start. `0XFF`, `0xFFi`, and `0b1i` are syntax errors
under the longest match, and every consumer rejects them today. A scanner that
a later node writes can accept them by mistake: it reads `0X` as a prefix, as C
and Java do, or it reads an optional `i` after each literal. Such a scanner
fails the probe, and no node has to delete a line. The tree-sitter step of CI
leaves them out for good, as it does for `174` to `176`.

The twins of the suffix rule are in `166`: `1i in [1i, 2i]`, `case 1i if t`,
`1.5 in [1.5]`, and `case 1.5 if t` with a space. The same probe pins the
other side of the rule: a hexadecimal or a binary literal has no suffix, so
`0x1in [1i]`, `0b1in [1i]`, and `case 0x1if t` are valid.

One rule of the Workers and Tasks section has no spec probe: a `print`
line from one worker never mixes with a line from another worker. Its
output order depends on timing between threads, and a spec probe compares
an exact stdout. `tools/check_print_lines.py` checks it with
`test/print-lines/two_workers.lox`, and does not use the order of lines
between workers.

`jvm-only/61_operator_overload` and `jvm-only/defer_replaces_overflow` sit one
level down because this directory's own files are walked non-recursively by
`tools/diff_runtimes.py` (native against the JVM backend). The
operator-overloading probe is named directly by `tools/check_jvm_probes.sh`
and `tools/check_qbe_probes.sh`; `defer_replaces_overflow` is named by
`tools/check_jvm_probes.sh` for the JVM checkpoint.

`jvm-only/known-divergence/52_fat_frame_stack_divergence` sits a second level
down for the opposite reason: it records a divergence on purpose (native must
fail, the JVM backend must succeed), so it must stay off every generic
byte-for-byte walk. `tools/diff_runtimes.py` walks a directory non-recursively,
so the CI step over `test/translation-probes/jvm-only/` never reaches it;
`tools/check_jvm_probes.sh` names it directly instead.

`53_stack_overflow_catchable` and `54_stack_overflow_reentrant_fatal` have
been promoted into this directory as `57_stack_overflow_catchable` and
`58_stack_overflow_reentrant_fatal` (issue #322) now that the JVM backend has
catchable stack overflow parity. `31_deep_recursion` used to sit beside them
for the same reason; it moved directly into this directory once the JVM
backend grew its own frame-count ceiling to match (issue #268).

`defer_overflow_during_unwind`, `defer_overflow_kind_spoof`,
`defer_throw_on_normal_return_during_unwind`, and
`defer_replaces_unrelated_fault_during_unwind` used to sit in `jvm-only/`
too. They have been promoted into this directory (issue #322) now that the
JVM backend matches on these stack-overflow unwind guard behaviors.

## Are these problems solved in the literature?

Each problem was mapped against compiler literature and real dynamic-language
JVM backends. **None is research-open** — every one decomposes into named,
textbook techniques with abundant precedent. The difficulty concentrates in one
place: no mainstream dynamic-language backend lowers from a clox-style *fused*
stack bytecode (they all keep locals and temporaries distinct in their own IR),
which is exactly why **P1/P3/P4 are `SOLVED-WITH-ADAPTATION`** while
**P5/P7/P8 are plain `SOLVED`** that merely consume P1's output.

- **P4 is the sharpest hazard.** The technique is standard, but the current
  backend plans are *provably wrong* (`CLOSE_UPVALUE`-as-no-op with hoisted
  cells) in a **test-evading** way — `V3` passes (`3 3 3`) while `V1` is silently
  miscompiled (`2 2 2` instead of `0 1 2`).
- **P1 is the foundational systemic risk.** Everything downstream consumes its
  slot-vs-temporary classification; get it wrong and the output fails to
  *verify*, not merely misbehave.
- **P6 is not really a codegen problem** — it is a runtime-library contract to
  specify (one `Callable` interface, uniform boxing, dispatch helpers).

| Problem | Verdict | Technique — precedent |
|---|---|---|
| **P1** Abstract-stack reconstruction | `SOLVED-WITH-ADAPTATION` | Abstract interpretation of stack effects (the verifier's own data-flow) + stack→register de-stacking — *no tool ingests clox's fused local/stack bytecode*, so the local/temporary partition must be rebuilt first (Soot Baf→Jimple; ASM `COMPUTE_MAXS`) |
| **P2** Peek-not-pop stack effects | `SOLVED` | Stack-effect normalization: `dup`/`dup_x1` for assignment-as-expression, or fuse the `SET_*;POP` idiom into a plain store — *exactly what `javac` emits for value-producing stores* |
| **P3** CFG recovery + verifier legality | `SOLVED-WITH-ADAPTATION` | Leaders-algorithm CFG recovery + uniform `Object` at merges to satisfy the type-merge rule — must then synthesize JVM `StackMapTable` / CIL `.maxstack` (ASM `COMPUTE_FRAMES`; Jython/Clojure/Kotlin all do this) |
| **P4** Closures: capture + cell lifetime | `SOLVED-WITH-ADAPTATION` | Closure conversion + **assignment conversion** (box captured mutable vars into heap cells) — `CLOSE_UPVALUE` = *fresh cell per iteration*, not a no-op (cf. C# 5 loop-var change; Scala/Kotlin `Ref`; ORBIT/Dybvig) |
| **P5** Calling-convention impedance | `SOLVED` | ABI/prologue lowering + argument marshalling into a generic `call(receiver, Object[])`, with `RETURN` selecting `areturn`/void — *precisely Rhino `Callable.call`, Jython `__call__`, JRuby `DynamicMethod.call`* (consumes P1) |
| **P6** Runtime polymorphism behind opcodes | `RUNTIME-DESIGN` | Uniform boxed values + one dispatch interface/helper set — a runtime contract, not a codegen algorithm (cf. Clojure `IFn`/`RT`, Jython `PyObject`, DLR `CallSite`, Nashorn `invokedynamic`) |
| **P7** Aggregate construction from N temps | `SOLVED` | Spill the N stack temps then array-init (`dup`/`aastore` / `newarr`/`stelem`) — a mechanical reshape (AST compilers sidestep it entirely; cf. Clojure `VectorExpr`, Groovy) |
| **P8** Opcode fusion + switch/iterator lowering | `SOLVED` | `GET_TAG`→`tableswitch`/CIL `switch` with box/unbox peephole fusion; for-in → `hasNext()`/`next()` desugar — *cf. `javac`/Kotlin enum-switch (`$SwitchMap` + `tableswitch`)* (consumes P1/P3) |

### Key references

- **Verification / stack-state merge:** JVMS §4.10 (type-checking verifier, merge
  rule), §4.7.4 (`StackMapTable`); ECMA-335 (CLI) III §1.7.5 & §1.8.1.3, II §25.4.3
  (`.maxstack`); Leroy, *Java Bytecode Verification* (2003).
- **CFG / de-stacking:** Dragon 2e §8.4 (leaders algorithm), §8.7 (peephole);
  Vallée-Rai et al., *Soot* — Baf→Jimple (CASCON 1999); ASM `COMPUTE_MAXS`/`COMPUTE_FRAMES`.
- **Closures:** Appel, *Modern Compiler Implementation* Ch. 15 (closure conversion);
  ORBIT (SIGPLAN '86) & Dybvig (1987) (assignment conversion / boxing);
  Nystrom, *Crafting Interpreters* Ch. 25 (`closeUpvalues` at scope exit).
- **Calling convention / switches:** Appel Ch. 6 (activation records); JVMS §3.10
  (switches), §6.5 (`invoke*`, `dup` family, `tableswitch`); JLS §14.14.2 (for-each
  desugaring).
- **Precedents (dynamic language → JVM/.NET):** Jython, Rhino/Nashorn, JRuby,
  Clojure, Groovy, Kotlin, Scala; IronPython/IronRuby (DLR); GraalVM/Truffle.

> Verdicts are a literature-mapping pass over P1–P8; the full problem statements,
> evidence, and the implied backend pipeline are in
> `../../docs/reference/bytecode-translation-problems.md`.
