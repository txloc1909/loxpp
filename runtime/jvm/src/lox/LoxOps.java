package lox;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.List;
import java.util.Map;

/**
 * Static helpers for every opcode that is not pure stack motion. Semantics
 * come from src/vm.cpp; error text is copied where practical, but the
 * differential gate compares stdout only, so wording is not
 * load-bearing — only the value each helper produces is.
 */
public final class LoxOps {
    private LoxOps() {}

    // ------------------------------------------------------------------
    // Error construction helpers
    // ------------------------------------------------------------------

    /**
     * Constructs a LoxError wrapping an Error instance with the given kind
     * and message. This allows caught exceptions to access .kind and .message
     * fields via the Error class.
     */
    public static LoxError makeError(String kind, String message) {
        Object error = LoxRuntime.makeError(kind, message);
        return new LoxError(message, error);
    }

    // ------------------------------------------------------------------
    // Operator overloading dispatch (issue #472)
    // ------------------------------------------------------------------

    /**
     * True for a user instance. A caught Error value is a LoxInstance under
     * ERROR_CLASS here but a distinct ObjError on native (which never
     * dispatches operator methods on it), so it must be excluded.
     */
    private static boolean isOperatorReceiver(Object v) {
        return v instanceof LoxInstance &&
               ((LoxInstance)v).klass != LoxRuntime.ERROR_CLASS;
    }

    /** The resolved dunder method on {@code receiver}, or null when absent. */
    private static LoxClosure findDunder(Object receiver, String name) {
        if (!isOperatorReceiver(receiver)) {
            return null;
        }
        return ((LoxInstance)receiver).klass.findMethod(name);
    }

    private static boolean checkBooleanResult(Object result) {
        if (!(result instanceof Boolean)) {
            throw makeError("OperatorResultTypeError",
                            "Operator method must return a Boolean.");
        }
        return (Boolean)result;
    }

    private static double checkNumberResult(Object result) {
        if (!(result instanceof Double)) {
            throw makeError("OperatorResultTypeError",
                            "Operator method must return a Number.");
        }
        return (Double)result;
    }

    private static String checkStringResult(Object result) {
        if (!(result instanceof String)) {
            throw makeError("OperatorResultTypeError",
                            "Operator method must return a String.");
        }
        return (String)result;
    }

    // ------------------------------------------------------------------
    // Handler liveness (issue #319)
    // ------------------------------------------------------------------

    /**
     * Count of PUSH_HANDLER regions currently open across the whole call
     * stack — mirrors src/runtime.h's Runtime::m_handlerStack.size(), read the same
     * way Runtime::call() reads it: a fault's fatal-fast-path check (no handler
     * live anywhere in the program) tests emptiness, not any static,
     * per-call-site knowledge of whether a try/catch encloses this call
     * (LoxClosure.callAsSelf's arity and stack-overflow checks).
     * enterHandler() is called from the generated program's own
     * PUSH_HANDLER translation (jvm_emitter.cpp); exitHandler() is called
     * both from POP_HANDLER (the normal-exit path) and from the shared
     * handler-entry code jvm_emitter.cpp emits for every try/catch
     * (exceptional exit — POP_HANDLER's own translation never runs on
     * that path, the same reason runDefers needed a second call site for
     * defer-using functions, see emitChunk's defer catch-all handler).
     *
     * <p>One counter per task (LoxTask.Owned.handlerDepth), like native's
     * m_handlerStack.size() for the task. A resumed coroutine's handler
     * records sit above the resumer's, so a coroutine sees the resumer's
     * live handlers; it hides its own while suspended (see LoxCoroutine's
     * snapshot).
     */
    public static void enterHandler() { LoxWorker.current().owned().handlerDepth++; }

    public static void exitHandler() { LoxWorker.current().owned().handlerDepth--; }

    public static boolean isHandlerLive() {
        return LoxWorker.current().owned().handlerDepth > 0;
    }

    /**
     * Boxed (an {@code Integer}) so the generated program's own
     * Object-typed local (jvm_emitter.cpp's Emitter::savedHandlerDepthSlot)
     * can hold the snapshot directly. JVM permits {@code areturn} from
     * inside a still-open protected region — unlike CIL, nothing forces an
     * early return through a shared exit point — so a `return` there
     * leaves PUSH_HANDLER's own enterHandler() call unmatched: neither
     * POP_HANDLER's translation nor the handler-entry code's own
     * exitHandler() call ever runs on that path either. getHandlerDepth()/
     * restoreHandlerDepth() let emitReturn snapshot this counter at
     * function entry and restore it at every actual return, undoing that
     * leak regardless of how many regions were abandoned this way (issue
     * #319, reviewer round 2).
     */
    public static Object getHandlerDepth() {
        return LoxWorker.current().owned().handlerDepth;
    }

    public static void restoreHandlerDepth(Object depth) {
        LoxWorker.current().owned().handlerDepth = (Integer)depth;
    }

    // Package-private read/write for LoxCoroutine's suspend/resume snapshot.
    static int handlerDepthValue() { return LoxWorker.current().owned().handlerDepth; }

    static void setHandlerDepthValue(int depth) {
        LoxWorker.current().owned().handlerDepth = depth;
    }

    // ------------------------------------------------------------------
    // Coroutines (spec/04-semantics.md, §Coroutine)
    // ------------------------------------------------------------------

    /**
     * Depth of host frames that call into Lox code — {@code __str__} from
     * stringify, {@code __hash__}/{@code __eq__} from a map-key probe, a
     * reflection callback, or a deferred-call drain. Mirrors src/runtime.h's
     * Runtime::m_reentrantRunDepth: such a frame cannot be frozen into a
     * coroutine snapshot, so a {@code yield} reached beneath one is a runtime
     * error. Per-thread: a coroutine's own virtual thread starts at 0, so the
     * callback depth of the resumer never leaks in.
     */
    private static final ThreadLocal<Integer> callbackDepth =
        ThreadLocal.withInitial(() -> 0);

    static void enterCallback() { callbackDepth.set(callbackDepth.get() + 1); }

    static void exitCallback() { callbackDepth.set(callbackDepth.get() - 1); }

    /**
     * The callback depth of the whole call chain of the current task: this
     * thread's own, plus what each coroutine recorded of its resumer when it
     * was resumed. A task switch suspends every frame of that chain, so it is
     * legal only when this is 0 (spec/04-semantics.md, task.receive, step
     * 3).
     */
    static int callbackDepthOfChain() {
        int depth = callbackDepth.get();
        LoxCoroutine co = LoxCoroutine.currentOrNull();
        return co == null ? depth : depth + co.callbackBelow();
    }

    /**
     * The YIELD opcode. Suspends the current coroutine, delivering
     * {@code value}, and returns what the next resume sent. Outside every
     * coroutine that the task resumed, the task itself is the coroutine
     * (spec/04-semantics.md, yield Expression): it joins the back of its
     * worker's run queue, the value is discarded, and the yield evaluates to
     * nil.
     */
    public static Object yield(Object value) {
        if (callbackDepth.get() > 0) {
            throw makeError("YieldAcrossNativeError",
                            "Cannot yield across a native callback.");
        }
        LoxCoroutine co = LoxCoroutine.currentOrNull();
        if (co == null) {
            LoxWorker.current().yieldTask();
            return null;
        }
        return co.yieldValue(value);
    }

    /**
     * Runs a method the runtime itself calls through to Lox code — {@code
     * __str__} from stringify, {@code __hash__}/{@code __eq__} from a map-key
     * probe — marking a host frame so a {@code yield} beneath it is rejected
     * (see callbackDepth). An operator dunder that a bytecode opcode dispatches
     * (ADD, EQUAL, IN, GET_ITER, CALL, ...) runs in the interpreter loop, not
     * through here, and a yield there is legal, matching native's own
     * Runtime::m_reentrantRunDepth.
     */
    private static Object invokeDunder(LoxClosure fn, Object self,
                                       Object[] args) {
        enterCallback();
        try {
            return fn.callAsSelf(self, args);
        } finally {
            exitCallback();
        }
    }

    // ------------------------------------------------------------------
    // Truthiness (operator! in value.h: numbers and objects are truthy)
    // ------------------------------------------------------------------

    public static boolean isFalsy(Object v) {
        if (v instanceof Boolean) {
            return !(Boolean)v;
        }
        return v == null;
    }

    public static Object not(Object v) { return isFalsy(v); }

    // ------------------------------------------------------------------
    // Arithmetic
    // ------------------------------------------------------------------

    public static double checkNumber(Object v) {
        if (!(v instanceof Double)) {
            throw makeError("ArithmeticTypeError",
                                "Operand must be a number.");
        }
        return (Double)v;
    }

    private static void checkNumbers(Object a, Object b) {
        if (!(a instanceof Double) || !(b instanceof Double)) {
            throw makeError("ArithmeticTypeError",
                                "Operands must be numbers.");
        }
    }

    public static Object add(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return (Double)a + (Double)b;
        }
        // A long sum wraps in two's complement, as spec/04-semantics.md's
        // operand table requires, and Java's long arithmetic does the same.
        if (a instanceof Long && b instanceof Long) {
            return (Long)a + (Long)b;
        }
        if (a instanceof String && b instanceof String) {
            return (String)a + (String)b;
        }
        LoxClosure dunder = findDunder(a, "__add__");
        if (dunder != null) {
            return dunder.callAsSelf(a, new Object[] {b});
        }
        dunder = findDunder(b, "__radd__");
        if (dunder != null) {
            return dunder.callAsSelf(b, new Object[] {a});
        }
        throw makeError(
            "ConcatenationTypeError",
            "Operands must be two numbers, two strings, or a string and a number.");
    }

    public static Object subtract(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return (Double)a - (Double)b;
        }
        if (a instanceof Long && b instanceof Long) {
            return (Long)a - (Long)b;
        }
        LoxClosure dunder = findDunder(a, "__sub__");
        if (dunder != null) {
            return dunder.callAsSelf(a, new Object[] {b});
        }
        dunder = findDunder(b, "__rsub__");
        if (dunder != null) {
            return dunder.callAsSelf(b, new Object[] {a});
        }
        checkNumbers(a, b);
        throw new AssertionError("checkNumbers must throw");
    }

    public static Object multiply(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return (Double)a * (Double)b;
        }
        if (a instanceof Long && b instanceof Long) {
            return (Long)a * (Long)b;
        }
        LoxClosure dunder = findDunder(a, "__mul__");
        if (dunder != null) {
            return dunder.callAsSelf(a, new Object[] {b});
        }
        dunder = findDunder(b, "__rmul__");
        if (dunder != null) {
            return dunder.callAsSelf(b, new Object[] {a});
        }
        checkNumbers(a, b);
        throw new AssertionError("checkNumbers must throw");
    }

    public static Object divide(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return (Double)a / (Double)b;
        }
        if (a instanceof Long && b instanceof Long) {
            long divisor = (Long)b;
            if (divisor == 0L) {
                throw makeError("DivisionByZeroError", "Division by zero.");
            }
            // Math.floorDiv wraps Long.MIN_VALUE / -1 to Long.MIN_VALUE, as
            // the spec's min-div-neg1 row requires, and never throws there.
            return Math.floorDiv((Long)a, divisor);
        }
        LoxClosure dunder = findDunder(a, "__div__");
        if (dunder != null) {
            return dunder.callAsSelf(a, new Object[] {b});
        }
        dunder = findDunder(b, "__rdiv__");
        if (dunder != null) {
            return dunder.callAsSelf(b, new Object[] {a});
        }
        checkNumbers(a, b);
        throw new AssertionError("checkNumbers must throw");
    }

    /**
     * Floor-division sign: the result takes the sign of `b` (Python/Lua rule),
     * matching vm.cpp exactly.
     */
    public static Object modulo(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            double bd = (Double)b;
            double result =
                (Double)a % bd; // Java's `%` on doubles is fmod, per JLS 15.17.3
            if (result != 0 && (result < 0) != (bd < 0)) {
                result += bd;
            }
            return result;
        }
        if (a instanceof Long && b instanceof Long) {
            long divisor = (Long)b;
            if (divisor == 0L) {
                throw makeError("DivisionByZeroError", "Division by zero.");
            }
            // Math.floorMod(Long.MIN_VALUE, -1) is 0, as the spec's
            // min-mod-neg1 row requires, and never throws there.
            return Math.floorMod((Long)a, divisor);
        }
        LoxClosure dunder = findDunder(a, "__mod__");
        if (dunder != null) {
            return dunder.callAsSelf(a, new Object[] {b});
        }
        dunder = findDunder(b, "__rmod__");
        if (dunder != null) {
            return dunder.callAsSelf(b, new Object[] {a});
        }
        checkNumbers(a, b);
        throw new AssertionError("checkNumbers must throw");
    }

    public static Object negate(Object a) {
        if (a instanceof Double) {
            return -((Double)a);
        }
        // Negating Long.MIN_VALUE wraps to itself in Java's long arithmetic,
        // as the spec's neg-min row requires.
        if (a instanceof Long) {
            return -((Long)a);
        }
        LoxClosure dunder = findDunder(a, "__neg__");
        if (dunder != null) {
            return dunder.callAsSelf(a, new Object[0]);
        }
        checkNumber(a);
        throw new AssertionError("checkNumber must throw");
    }

    // ------------------------------------------------------------------
    // Bit operators (spec/04-semantics.md, Bit Operators)
    // ------------------------------------------------------------------

    /** Both operands must be Ints; a bit operator has no operator protocol. */
    private static void checkInts(Object a, Object b) {
        if (!(a instanceof Long) || !(b instanceof Long)) {
            throw makeError("BitwiseTypeError", "Operands must be Ints.");
        }
    }

    public static Object bitAnd(Object a, Object b) {
        checkInts(a, b);
        return (Long)a & (Long)b;
    }

    public static Object bitOr(Object a, Object b) {
        checkInts(a, b);
        return (Long)a | (Long)b;
    }

    public static Object bitXor(Object a, Object b) {
        checkInts(a, b);
        return (Long)a ^ (Long)b;
    }

    public static Object bitNot(Object a) {
        if (!(a instanceof Long)) {
            throw makeError("BitwiseTypeError", "Operand must be an Int.");
        }
        return ~(Long)a;
    }

    /** The three shifts share the operand-kind and count-range checks. */
    private static long shiftCount(Object a, Object b) {
        // The kind of BOTH operands is checked before the range of the count,
        // so `1i << 64.5` is a kind fault, not a count fault.
        checkInts(a, b);
        long count = (Long)b;
        if (count < 0L || count > 63L) {
            throw makeError("ShiftCountError",
                            "Shift count must be an Int from 0i to 63i.");
        }
        return count;
    }

    public static Object shiftLeft(Object a, Object b) {
        long count = shiftCount(a, b);
        return (Long)a << (int)(count & 63L);
    }

    public static Object shiftRight(Object a, Object b) {
        long count = shiftCount(a, b);
        return (Long)a >> (int)(count & 63L);
    }

    public static Object shiftRightUnsigned(Object a, Object b) {
        long count = shiftCount(a, b);
        return (Long)a >>> (int)(count & 63L);
    }

    // ------------------------------------------------------------------
    // Comparisons
    // ------------------------------------------------------------------

    /**
     * Strings compare by content, not identity: the native VM relies on
     * interning (equal content -> same ObjString pointer) to fold string
     * equality into its generic Obj* identity check. This runtime does not
     * intern computed strings (ADD produces a fresh java.lang.String each
     * time), so string equality is special-cased here instead.
     */
    public static boolean equal(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return ((Double)a).doubleValue() == ((Double)b).doubleValue();
        }
        // Two Longs compare by value. Their boxes are not the same object
        // outside the Long cache (-128..127), so an identity test here would
        // make equal Ints unequal.
        if (a instanceof Long && b instanceof Long) {
            return ((Long)a).longValue() == ((Long)b).longValue();
        }
        // __eq__ on the left operand, before the type-based fallthrough, so an
        // Instance that defines it overrides identity equality.
        LoxClosure dunder = findDunder(a, "__eq__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(a, new Object[] {b}));
        }
        // Reflected __eq__ on the right operand.
        dunder = findDunder(b, "__eq__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(b, new Object[] {a}));
        }
        return identityEqual(a, b);
    }

    /**
     * The value/identity equality the built-in operators and the internal
     * comparison sites use. Unlike {@link #equal}, it never consults
     * {@code __eq__}: `in` against a List and `list.remove` keep identity
     * equality (spec/03-types.md, spec/04-semantics.md).
     */
    private static boolean identityEqual(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return ((Double)a).doubleValue() == ((Double)b).doubleValue();
        }
        if (a instanceof Long && b instanceof Long) {
            return ((Long)a).longValue() == ((Long)b).longValue();
        }
        if (a instanceof Double || b instanceof Double) {
            return false;
        }
        if (a instanceof Long || b instanceof Long) {
            return false;
        }
        if (a instanceof Boolean && b instanceof Boolean) {
            return a.equals(b);
        }
        if (a instanceof String && b instanceof String) {
            return a.equals(b);
        }
        return a ==
            b; // nil (null == null) and every identity-equality object type
    }

    private static void checkNumbersForComparison(Object a, Object b) {
        if (!(a instanceof Double) || !(b instanceof Double)) {
            throw makeError("ComparisonTypeError",
                                "Operands must be numbers.");
        }
    }

    public static boolean greater(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return (Double)a > (Double)b;
        }
        if (a instanceof Long && b instanceof Long) {
            return (Long)a > (Long)b;
        }
        if (a instanceof String && b instanceof String) {
            // ISO-8859-1 strings are one char per byte, so compareTo's
            // UTF-16 code-unit order is the byte order spec/04-semantics.md
            // defines.
            return ((String)a).compareTo((String)b) > 0;
        }
        LoxClosure dunder = findDunder(a, "__gt__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(a, new Object[] {b}));
        }
        dunder = findDunder(b, "__rgt__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(b, new Object[] {a}));
        }
        checkNumbersForComparison(a, b);
        throw new AssertionError("checkNumbersForComparison must throw");
    }

    public static boolean less(Object a, Object b) {
        if (a instanceof Double && b instanceof Double) {
            return (Double)a < (Double)b;
        }
        if (a instanceof Long && b instanceof Long) {
            return (Long)a < (Long)b;
        }
        if (a instanceof String && b instanceof String) {
            return ((String)a).compareTo((String)b) < 0;
        }
        LoxClosure dunder = findDunder(a, "__lt__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(a, new Object[] {b}));
        }
        dunder = findDunder(b, "__rlt__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(b, new Object[] {a}));
        }
        checkNumbersForComparison(a, b);
        throw new AssertionError("checkNumbersForComparison must throw");
    }

    /**
     * The LEN opcode: List/String/Map built-in length, then __len__ on an
     * Instance (which must return a Number). Mirrors src/runtime.cpp's opLen.
     */
    public static Object len(Object v) {
        if (v instanceof LoxList) {
            return (double)((LoxList)v).elements.size();
        }
        if (v instanceof String) {
            return (double)((String)v).length();
        }
        if (v instanceof LoxMap) {
            return (double)((LoxMap)v).size();
        }
        LoxClosure dunder = findDunder(v, "__len__");
        if (dunder != null) {
            return checkNumberResult(dunder.callAsSelf(v, new Object[0]));
        }
        throw new LoxError("len() argument must be a list, string, or map.");
    }

    // ------------------------------------------------------------------
    // Sequences: in / slice / index
    // ------------------------------------------------------------------

    /**
     * Public for codegen's BUILD_MAP: every key must pass this before the map
     * is built, per vm.cpp.
     */
    public static void checkMapKey(Object key) {
        if (key == null || key instanceof Boolean || key instanceof String ||
            key instanceof Long) {
            return;
        }
        if (key instanceof Double) {
            if (Double.isNaN((Double)key)) {
                throw makeError("NaNKeyError", "NaN cannot be used as a map key.");
            }
            return;
        }
        if (key instanceof LoxInstance && isInstanceMapKey((LoxInstance)key)) {
            return;
        }
        throw makeError("InvalidMapKeyError",
                        "Map keys must be Bool, Number, Nil, String, or an object with __hash__ and __eq__.");
    }

    /** True when `key` is an Instance whose class defines both __hash__ and __eq__. */
    static boolean isInstanceMapKey(LoxInstance key) {
        return findDunder(key, "__hash__") != null
            && findDunder(key, "__eq__") != null;
    }

    /**
     * Key equality for a Map: the stored key's __eq__ (or identity fallback).
     * Unlike {@link #equal}, it never consults the lookup key's reflected
     * __eq__: a map collision runs only the stored key's method, matching
     * src/runtime.cpp's mapKeyEq and spec/04-semantics.md's Map rule.
     */
    static boolean keyEquals(Object stored, Object lookup) {
        LoxClosure dunder = findDunder(stored, "__eq__");
        if (dunder != null) {
            // A map key comparison runs inside the VM's own probe, not a
            // bytecode opcode: a yield beneath it cannot be captured.
            return checkBooleanResult(
                invokeDunder(dunder, stored, new Object[] {lookup}));
        }
        return identityEqual(stored, lookup);
    }

    /**
     * The Map bucket key for a valid map key. Equal keys give equal values.
     * LoxMap's LinkedHashMap spreads these values over its own buckets, so
     * they need not match the native bucket hash; the spec does not bind
     * either one. A scalar or String key uses its own hash; an Instance key
     * calls __hash__ and folds the Number result as a Number key. A
     * non-Number or NaN __hash__ result raises the catchable error.
     */
    static int hashKey(Object key) {
        if (key == null) {
            return 0;
        }
        if (key instanceof Boolean) {
            return (Boolean)key ? 1231 : 1237;
        }
        // Fold the Int's 64 bits to 32. Without this branch a Long key would
        // take the Instance path below.
        if (key instanceof Long) {
            long bits = (Long)key;
            return (int)(bits ^ (bits >>> 32));
        }
        if (key instanceof Double) {
            return foldDouble((Double)key);
        }
        if (key instanceof String) {
            return ((String)key).hashCode();
        }
        // Instance key; checkMapKey / checkMapKeyForNativeMethod already
        // confirmed both methods exist.
        Object result = invokeDunder(findDunder(key, "__hash__"), key,
                                     new Object[0]);
        if (!(result instanceof Double)) {
            throw makeError("OperatorResultTypeError",
                            "Operator method must return a Number.");
        }
        if (Double.isNaN((Double)result)) {
            throw makeError("NaNKeyError", "NaN cannot be used as a map key.");
        }
        return foldDouble((Double)result);
    }

    private static int foldDouble(double d) {
        // Fold the 64 bits to 32, with -0.0 canonicalized to +0.0, so the two
        // equal zeros give one bucket key.
        if (d == 0.0) {
            d = 0.0;
        }
        long bits = Double.doubleToLongBits(d);
        return (int)(bits ^ (bits >>> 32));
    }

    /**
     * The `has`/`del` map-method key check. Unlike {@link #checkMapKey},
     * this mirrors map_api.cpp's mapHasNative/mapDelNative exactly: a
     * single uncatchable fault with one combined message, not a catchable,
     * kind-split one. vm.cpp's opcodes (BUILD_MAP, IN, GET_INDEX,
     * SET_INDEX) and its native map methods (has/del) are not symmetric
     * here — this is a pre-existing native-VM design, not a JVM-specific
     * choice.
     */
    static void checkMapKeyForNativeMethod(Object key) {
        if (key == null || key instanceof Boolean || key instanceof String ||
            key instanceof Long) {
            return;
        }
        if (key instanceof Double && !Double.isNaN((Double)key)) {
            return;
        }
        if (key instanceof LoxInstance && isInstanceMapKey((LoxInstance)key)) {
            return;
        }
        throw new LoxError(
            "Map keys must be Bool, Number, Nil, String, or an object with __hash__ and __eq__. NaN is not allowed.");
    }

    /**
     * Operand order matches the on-stack order (elem below seq) — chunk.h's IN
     * pops [elem, seq].
     */
    public static boolean in(Object elem, Object seq) {
        if (seq instanceof LoxList) {
            for (Object v : ((LoxList)seq).elements) {
                if (identityEqual(v, elem)) {
                    return true;
                }
            }
            return false;
        }
        if (seq instanceof String) {
            if (!(elem instanceof String)) {
                throw new LoxError(
                    "Left operand of 'in' on a string must be a string.");
            }
            return ((String)seq).contains((String)elem);
        }
        if (seq instanceof LoxMap) {
            checkMapKey(elem);
            return ((LoxMap)seq).has(elem);
        }
        LoxClosure dunder = findDunder(seq, "__contains__");
        if (dunder != null) {
            return checkBooleanResult(dunder.callAsSelf(seq, new Object[] {elem}));
        }
        throw new LoxError(
            "Right operand of 'in' must be a list, string, or map.");
    }

    private static long sliceIndex(Object v) {
        if (v instanceof Long) {
            long n = (Long)v;
            if (n < 0) {
                throw new LoxError("Slice index must be non-negative.");
            }
            return n;
        }
        if (!(v instanceof Double)) {
            throw new LoxError("Slice index must be a number.");
        }
        double d = (Double)v;
        if (d != Math.floor(d)) {
            throw new LoxError("Slice index must be an integer.");
        }
        if (d < 0.0) {
            throw new LoxError("Slice index must be non-negative.");
        }
        return (long)d;
    }

    /**
     * [seq, start, end] — the same parameter order the operand stack holds
     * bottom-up.
     */
    public static Object slice(Object seq, Object startVal, Object endVal) {
        if (!(seq instanceof LoxList) && !(seq instanceof String)) {
            LoxClosure dunder = findDunder(seq, "__slice__");
            if (dunder != null) {
                return dunder.callAsSelf(seq, new Object[] {startVal, endVal});
            }
            throw new LoxError("Slice requires a List or String.");
        }
        long start = sliceIndex(startVal);
        long end = sliceIndex(endVal);
        if (seq instanceof LoxList) {
            List<Object> src = ((LoxList)seq).elements;
            int n = src.size();
            int s = (int)Math.min(start, n);
            int e = (int)Math.min(end, n);
            LoxList result = new LoxList();
            if (s < e) {
                result.elements.addAll(src.subList(s, e));
            }
            return result;
        }
        String str = (String)seq;
        int n = str.length();
        int s = (int)Math.min(start, n);
        int e = (int)Math.min(end, n);
        return (s < e) ? str.substring(s, e) : "";
    }

    private static int boundedIndex(Object indexVal, int size, String kind) {
        // An Int is already integral and may be far outside the int range, so
        // the bounds test runs on the 64-bit value, never on a narrowed one.
        if (indexVal instanceof Long) {
            long n = (Long)indexVal;
            if (n < 0 || n >= size) {
                throw makeError("IndexOutOfBoundsError",
                                kind + " index out of bounds.");
            }
            return (int)n;
        }
        if (!(indexVal instanceof Double)) {
            throw makeError("IndexTypeError",
                                kind + " index must be a number.");
        }
        double d = (Double)indexVal;
        if (d != Math.floor(d)) {
            throw makeError("IndexNotIntegerError",
                                kind + " index must be an integer.");
        }
        int idx = (int)d;
        if (idx < 0 || idx >= size) {
            throw makeError("IndexOutOfBoundsError",
                                kind + " index out of bounds.");
        }
        return idx;
    }

    // BUILD_LIST's own helper (the JVM emitter lowers this one opcode
    // family ahead of the rest of the aggregates scope it belongs to:
    // docs/records/backend-implementation-dag.md — V1_fresh_cell and V3_loopvar,
    // the closures/upvalues checkpoint's own closure-correctness probes,
    // both build and index a list of the very closures under test, so that
    // checkpoint cannot run to completion without it). `elements` arrives in
    // first-to-last order already (vm.cpp's BUILD_LIST pops its operands
    // top-to-bottom into a bottom-to-top array; the JVM emitter mirrors
    // that same order building this one, same as it already does for
    // LoxOps.call's args array).
    public static LoxList buildList(Object[] elements) {
        LoxList list = new LoxList();
        for (Object e : elements) {
            list.elements.add(e);
        }
        return list;
    }

    /**
     * BUILD_MAP's own helper, same P7 spill-then-materialize shape
     * as {@link #buildList}, doubled: {@code kv} holds {@code count * 2}
     * elements, {@code [key0, val0, key1, val1, ...]}, in the same
     * first-to-last order the JVM emitter already builds for buildList's own
     * array (emitBuildMap, jvm_emitter.cpp). vm.cpp validates every key
     * before writing any pair ("Validate all keys before any allocation");
     * this keeps that same two-pass shape, so a bad key never leaves a
     * partially-built map behind.
     */
    public static LoxMap buildMap(Object[] kv) {
        for (int i = 0; i < kv.length; i += 2) {
            checkMapKey(kv[i]);
        }
        LoxMap map = new LoxMap();
        for (int i = 0; i < kv.length; i += 2) {
            map.put(kv[i], kv[i + 1]);
        }
        return map;
    }

    // BINDING INVARIANT: no Lox value may be a bare Object[]. The captured-
    // local discriminator (ensureCapturedCell, jvm_emitter.cpp) tells a
    // ref-cell from a raw value at run time with `instanceof [Ljava/lang/
    // Object;` on whatever a local slot holds. A bare Object[] stored into a
    // slot reads as a cell, so every GET_LOCAL/SET_LOCAL of a captured slot
    // in that program would silently read/write its element 0 instead of
    // the value itself — no verifier error, no exception, just a wrong
    // answer. Every aggregate here is a named class instead (LoxList,
    // LoxMap, LoxEnum, LoxClosure, LoxInstance, LoxFile); the only Object[]
    // uses in this runtime are LoxEnum.payload and CALL/BUILD_LIST/
    // BUILD_MAP's own argument arrays, and none of those ever reaches a
    // local slot. Wrap any new aggregate type in a named class too, and see
    // JvmObjectArrayInvariantTest for the enforcement.
    public static Object getIndex(Object collection, Object index) {
        if (collection instanceof LoxList) {
            List<Object> elements = ((LoxList)collection).elements;
            return elements.get(boundedIndex(index, elements.size(), "List"));
        }
        if (collection instanceof String) {
            String s = (String)collection;
            return String.valueOf(
                s.charAt(boundedIndex(index, s.length(), "String")));
        }
        if (collection instanceof LoxMap) {
            checkMapKey(index);
            return ((LoxMap)collection)
                .get(index); // absent key and a stored nil both read back as
                             // null
        }
        if (collection instanceof LoxEnum) {
            // Enum field indexing is fatal on native (vm.cpp's GET_INDEX
            // uses RAISE_ERROR here, not tryCatchableError) — unlike List/
            // String/Map indexing just above, which is catchable.
            Object[] payload = ((LoxEnum)collection).payload;
            if (index instanceof Long) {
                long n = (Long)index;
                if (n < 0 || n >= payload.length) {
                    throw new LoxError("Enum field index " + n +
                                        " out of range.");
                }
                return payload[(int)n];
            }
            if (!(index instanceof Double)) {
                throw new LoxError("Enum field index must be a number.");
            }
            double n = (Double)index;
            // NaN, +-infinity, and a magnitude outside int's range have no
            // well-defined narrowing conversion to int (JLS 5.1.3 sends
            // NaN to 0 and an out-of-range value to Integer.MIN_VALUE/
            // MAX_VALUE, silently landing in bounds for a small enum) and
            // can never be a valid field index either way, so report them
            // out of range directly from the value's own text instead of
            // narrowing first — matches src/object.cpp's stringify().
            if (!Double.isFinite(n) || n < Integer.MIN_VALUE ||
                    n > Integer.MAX_VALUE) {
                throw new LoxError("Enum field index " + formatNumber(n) +
                                        " out of range.");
            }
            if (n != Math.floor(n)) {
                throw new LoxError("Enum field index must be an integer.");
            }
            int idx = (int)n;
            if (idx < 0 || idx >= payload.length) {
                throw new LoxError("Enum field index " + idx +
                                        " out of range.");
            }
            return payload[idx];
        }
        LoxClosure dunder = findDunder(collection, "__index_get__");
        if (dunder != null) {
            return dunder.callAsSelf(collection, new Object[] {index});
        }
        throw makeError("NotIndexableError",
                            "Only lists, strings, and maps can be indexed.");
    }

    public static Object setIndex(Object collection, Object index,
                                  Object value) {
        if (collection instanceof String) {
            // Fatal on native (vm.cpp's SET_INDEX uses RAISE_ERROR here) —
            // unlike the "not a List or Map at all" case just below, which
            // is catchable.
            throw new LoxError(
                "Strings are immutable and cannot be indexed for assignment.");
        }
        if (collection instanceof LoxMap) {
            checkMapKey(index);
            ((LoxMap)collection).put(index, value);
            return value;
        }
        LoxClosure dunder = findDunder(collection, "__index_set__");
        if (dunder != null) {
            dunder.callAsSelf(collection, new Object[] {index, value});
            return value; // assignment value, not the method's return
        }
        if (!(collection instanceof LoxList)) {
            throw makeError(
                "NotIndexableError",
                "Only lists and maps can be indexed for assignment.");
        }
        List<Object> elements = ((LoxList)collection).elements;
        elements.set(boundedIndex(index, elements.size(), "List"), value);
        return value; // assignment is an expression
    }

    public static LoxIterator getIter(Object iterable) {
        LoxClosure dunder = findDunder(iterable, "__iter__");
        if (dunder != null) {
            Object result = dunder.callAsSelf(iterable, new Object[0]);
            if (!(result instanceof LoxList) && !(result instanceof String) &&
                !(result instanceof LoxMap) &&
                !(result instanceof LoxCoroutine)) {
                throw makeError("OperatorResultTypeError",
                                "Operator method must return a sequence.");
            }
            return new LoxIterator(result);
        }
        if (!(iterable instanceof LoxList) && !(iterable instanceof String) &&
            !(iterable instanceof LoxMap) &&
            !(iterable instanceof LoxCoroutine)) {
            throw new LoxError(
                "Value is not iterable (expected list, string, map, or coroutine).");
        }
        return new LoxIterator(iterable);
    }

    /**
     * ITER_HAS_NEXT/ITER_NEXT operate on the copy a preceding GET_LOCAL
     * already loaded (P8) — the iterator's own local slot is untouched, and
     * neither opcode consumes it. A plain cast is enough: GET_ITER is the
     * only producer of a {@link LoxIterator} value, so this cast can never
     * see anything else.
     */
    public static boolean iterHasNext(Object it) {
        return ((LoxIterator)it).hasNext();
    }

    public static Object iterNext(Object it) {
        return ((LoxIterator)it).next();
    }

    /**
     * Matches Op::IS_SEQ exactly: List and String only — Map is not included
     * (vm.cpp).
     */
    public static boolean isSeq(Object v) {
        return v instanceof LoxList || v instanceof String;
    }

    /**
     * Builds, but does not throw, the error. The JVM emitter needs a real
     * terminal instruction in the generated bytecode, not only a void call
     * the verifier cannot prove always throws; it takes the returned object
     * and follows it with an athrow itself.
     */
    public static LoxError matchError() {
        return makeError("MatchError", "No matching arm in match expression.");
    }

    /**
     * Wrap a user-thrown Lox++ value in a LoxError for throw statement
     * execution. The value is carried as a field in the LoxError for later
     * catch binding.
     */
    public static LoxError makeThrowable(Object value) {
        // If the value is a string, use it as the message; otherwise use
        // toString()
        String message = stringify(value);
        return new LoxError(message, value);
    }

    // ------------------------------------------------------------------
    // instanceof / properties / methods
    // ------------------------------------------------------------------

    /**
     * Never throws: an undefined or non-class name simply fails to match, as
     * in vm.cpp's INSTANCEOF.
     */
    public static boolean instanceOf(Object val, LoxGlobals globals,
                                     String className) {
        if (!(val instanceof LoxInstance) || !globals.isDefined(className)) {
            return false;
        }
        Object classVal = globals.get(className);
        if (!(classVal instanceof LoxClass)) {
            return false;
        }
        LoxClass target = (LoxClass)classVal;
        LoxClass k = ((LoxInstance)val).klass;
        while (k != null) {
            if (k == target) {
                return true;
            }
            k = k.superclass();
        }
        return false;
    }

    public static Object getProperty(Object obj, String name) {
        if (obj instanceof LoxFile) {
            LoxCallable m = ((LoxFile)obj).getMethod(name);
            if (m == null) {
                throw new LoxError("Undefined property '" + name +
                                        "' on file.");
            }
            return m;
        }
        if (obj instanceof LoxMap) {
            LoxCallable m = ((LoxMap)obj).getMethod(name);
            if (m == null) {
                throw new LoxError("Undefined property '" + name +
                                        "' on map.");
            }
            return m;
        }
        if (obj instanceof LoxSocket) {
            LoxCallable m = ((LoxSocket)obj).getMethod(name);
            if (m == null) {
                throw new LoxError("Undefined property '" + name +
                                        "' on socket.");
            }
            return m;
        }
        if (obj instanceof LoxServer) {
            LoxCallable m = ((LoxServer)obj).getMethod(name);
            if (m == null) {
                throw new LoxError("Undefined property '" + name +
                                        "' on server.");
            }
            return m;
        }
        if (obj instanceof LoxProcess) {
            LoxCallable m = ((LoxProcess)obj).getMethod(name);
            if (m == null) {
                throw new LoxError("Undefined property '" + name +
                                        "' on process.");
            }
            return m;
        }
        if (obj instanceof LoxCoroutine) {
            LoxCallable m = ((LoxCoroutine)obj).getMethod(name);
            if (m == null) {
                throw new LoxError("Undefined property '" + name +
                                        "' on coroutine.");
            }
            return m;
        }
        if (!(obj instanceof LoxInstance)) {
            throw new LoxError("Only instances have properties.");
        }
        LoxInstance instance = (LoxInstance)obj;
        if (instance.fields.containsKey(name)) {
            return instance.fields.get(name);
        }
        LoxClosure method = instance.klass.findMethod(name);
        if (method == null) {
            // Undefined property is only catchable for Error values.
            // Error instances can access their fields (.kind, .message, or
            // undefined ones via catch binding). Ordinary instances get a
            // fatal fault.
            if (instance.klass == LoxRuntime.ERROR_CLASS) {
                // Native's own text (src/vm.cpp's GET_PROPERTY, isError
                // branch) does not name the property.
                throw makeError("UndefinedPropertyError",
                                    "Undefined property on error.");
            }
            throw new LoxError("Undefined property '" + name + "'.");
        }
        return new LoxBoundMethod(instance, method);
    }

    public static Object setProperty(Object obj, String name, Object value) {
        // Native's Error is a distinct ObjError type, not an ObjInstance
        // (src/vm.cpp's SET_PROPERTY only accepts isInstance), so writing
        // to any name on a caught Error — including "message" or "kind" —
        // is fatal there. This runtime's Error is a LoxInstance under the
        // hood, so it must be excluded here explicitly.
        if (!(obj instanceof LoxInstance) ||
                ((LoxInstance)obj).klass == LoxRuntime.ERROR_CLASS) {
            throw new LoxError("Only instances have fields.");
        }
        ((LoxInstance)obj).fields.put(name, value);
        return value; // assignment is an expression
    }

    public static void defineMethod(LoxClass klass, String name,
                                    LoxClosure method) {
        klass.methods.put(name, method);
    }

    /**
     * The INHERIT opcode's guard. Codegen would otherwise need a raw
     * {@code checkcast} to LoxClass, which throws ClassCastException instead
     * of LoxError. Call this before constructing the subclass, so its
     * superclass is already validated.
     */
    public static LoxClass inherit(Object superclassVal) {
        if (!(superclassVal instanceof LoxClass)) {
            throw new LoxError("Superclass must be a class.");
        }
        return (LoxClass)superclassVal;
    }

    /**
     * The INHERIT opcode's own codegen entry point: mutates subclassVal in
     * place through {@link LoxClass#inheritFrom} — see that method's own
     * note for why a reconstructed object cannot stand in for it. Reuses
     * {@link #inherit} for the exact same validation and error text as the
     * guard above. Parameter order (subclass, then superclass) matches the
     * codegen call site's own push order — see emitInherit.
     */
    public static void inheritInto(Object subclassVal, Object superclassVal) {
        LoxClass superclass = inherit(superclassVal);
        ((LoxClass)subclassVal).inheritFrom(superclass);
    }

    /**
     * The GET_TAG opcode. A value that is not an enum value has the tag -1,
     * which no constructor has, so a constructor pattern does not match it.
     */
    public static double getTag(Object v) {
        if (!(v instanceof LoxEnum)) {
            return -1;
        }
        return ((LoxEnum)v).ctor.tag;
    }

    /**
     * The CALL opcode's runtime dispatch (P6, vm.cpp callValue): a closure, a
     * native, a bound method, a class (construction), and an enum
     * constructor all already implement {@link LoxCallable}, so one
     * {@code instanceof} covers every kind vm.cpp's callValue switches on.
     * Generated code never branches on the callee's kind — this is the one
     * place that does.
     */
    public static Object call(Object callee, Object[] args) {
        if (callee instanceof LoxCallable) {
            return ((LoxCallable)callee).call(args);
        }
        LoxClosure dunder = findDunder(callee, "__call__");
        if (dunder != null) {
            return dunder.callAsSelf(callee, args);
        }
        throw makeError("NotCallableError",
                            "Can only call functions, classes and enums.");
    }

    /**
     * The INVOKE fast path: dispatches on the receiver's runtime kind (P6),
     * not on one static type.
     */
    public static Object invoke(Object receiver, String name, Object[] args) {
        // Native's INVOKE opcode (src/vm.cpp) dispatches on isInstance/
        // isList/isFile/isMap, and its Error type is a distinct ObjError,
        // not an ObjInstance — an Error receiver falls straight to the
        // catchable "invalid receiver" case at the bottom. This runtime's
        // Error is a LoxInstance under the hood, so it must be excluded
        // from the instance branch below to land on the same case.
        if (receiver instanceof LoxInstance &&
                ((LoxInstance)receiver).klass != LoxRuntime.ERROR_CLASS) {
            LoxInstance instance = (LoxInstance)receiver;
            if (instance.fields.containsKey(name)) {
                Object fieldVal = instance.fields.get(name);
                if (fieldVal instanceof LoxCallable) {
                    return ((LoxCallable)fieldVal).call(args);
                }
                if (findDunder(fieldVal, "__call__") != null) {
                    return call(fieldVal, args);
                }
                throw new LoxError(
                    "Can only call functions, classes and enums.");
            }
            // Fatal on native (RAISE_ERROR): INVOKE's own method-not-found
            // case never special-cases Error (Error is excluded above, and
            // an ordinary instance has no catchable UndefinedPropertyError
            // path here — only GET_PROPERTY's Error branch does).
            LoxClosure method = instance.klass.findMethod(name);
            if (method == null) {
                throw new LoxError("Undefined property '" + name + "'.");
            }
            return method.callAsSelf(instance, args);
        }
        if (receiver instanceof LoxList) {
            return invokeListMethod((LoxList)receiver, name, args);
        }
        if (receiver instanceof LoxFile) {
            return invokeFileMethod((LoxFile)receiver, name, args);
        }
        if (receiver instanceof LoxMap) {
            return invokeMapMethod((LoxMap)receiver, name, args);
        }
        if (receiver instanceof LoxSocket) {
            return invokeSocketMethod((LoxSocket)receiver, name, args);
        }
        if (receiver instanceof LoxServer) {
            return invokeServerMethod((LoxServer)receiver, name, args);
        }
        if (receiver instanceof LoxProcess) {
            return invokeProcessMethod((LoxProcess)receiver, name, args);
        }
        if (receiver instanceof LoxCoroutine) {
            return invokeCoroutineMethod((LoxCoroutine)receiver, name, args);
        }
        throw makeError("InvalidReceiverError",
                        "Method called on invalid receiver.");
    }

    private static Object invokeCoroutineMethod(LoxCoroutine co, String name,
                                                Object[] args) {
        switch (name) {
        case "resume":
            return co.resume(args);
        case "status":
            requireArity(args, 0, "status");
            return co.statusName();
        default:
            // Fatal on native (runtimeError): INVOKE's method-not-found case.
            throw new LoxError("Undefined method '" + name + "' on coroutine.");
        }
    }

    private static Object invokeListMethod(LoxList list, String name,
                                           Object[] args) {
        switch (name) {
        case "append":
            if (args.length != 1) {
                throw new LoxError("'append' expects 1 argument but got " +
                                   args.length + ".");
            }
            list.elements.add(args[0]);
            return null;
        case "pop":
            if (args.length != 0) {
                throw new LoxError("'pop' expects 0 arguments but got " +
                                   args.length + ".");
            }
            if (list.elements.isEmpty()) {
                throw makeError("EmptyListError", "Cannot pop from an empty list.");
            }
            return list.elements.remove(list.elements.size() - 1);
        case "remove":
            if (args.length != 1) {
                throw new LoxError("'remove' expects 1 argument but got " +
                                   args.length + ".");
            }
            for (int i = 0; i < list.elements.size(); i++) {
                if (identityEqual(list.elements.get(i), args[0])) {
                    list.elements.remove(i);
                    return null;
                }
            }
            throw new LoxError("Value not found in list.");
        default:
            throw new LoxError("Undefined method '" + name + "' on list.");
        }
    }

    /**
     * Dispatches by name with no LoxNative allocation — the INVOKE fast path
     * matches vm.cpp's own fast path, which calls the native C function
     * directly and never builds an intermediate ObjNative per call.
     * {@link LoxMap#getMethod} allocates on every read for the
     * separate GET_PROPERTY case.
     */
    private static Object invokeMapMethod(LoxMap map, String name,
                                          Object[] args) {
        switch (name) {
        case "has":
            requireArity(args, 1, "has");
            checkMapKeyForNativeMethod(args[0]);
            return map.has(args[0]);
        case "del":
            requireArity(args, 1, "del");
            checkMapKeyForNativeMethod(args[0]);
            map.remove(args[0]);
            return null;
        case "keys": {
            requireArity(args, 0, "keys");
            LoxList list = new LoxList();
            for (Map.Entry<Object, Object> e : map.entrySet()) {
                list.elements.add(e.getKey());
            }
            return list;
        }
        case "values": {
            requireArity(args, 0, "values");
            LoxList list = new LoxList();
            for (Map.Entry<Object, Object> e : map.entrySet()) {
                list.elements.add(e.getValue());
            }
            return list;
        }
        case "entries": {
            requireArity(args, 0, "entries");
            LoxList list = new LoxList();
            for (Map.Entry<Object, Object> e : map.entrySet()) {
                LoxList pair = new LoxList();
                pair.elements.add(e.getKey());
                pair.elements.add(e.getValue());
                list.elements.add(pair);
            }
            return list;
        }
        default:
            throw new LoxError("Undefined method '" + name + "' on map.");
        }
    }

    /**
     * Same no-allocation dispatch as {@link #invokeMapMethod}, for the file
     * API.
     */
    private static Object invokeFileMethod(LoxFile file, String name,
                                           Object[] args) {
        switch (name) {
        case "read":
            requireArity(args, 0, "read");
            return file.read();
        case "readline":
            requireArity(args, 0, "readline");
            return file.readline();
        case "readlines":
            requireArity(args, 0, "readlines");
            return file.readlines();
        case "write":
            requireArity(args, 1, "write");
            file.write(checkStringArg(args[0], "write"));
            return null;
        case "writeline":
            requireArity(args, 1, "writeline");
            file.writeline(checkStringArg(args[0], "writeline"));
            return null;
        case "flush":
            requireArity(args, 0, "flush");
            file.flush();
            return null;
        case "close":
            requireArity(args, 0, "close");
            file.close();
            return null;
        default:
            throw new LoxError("Undefined method '" + name + "' on file.");
        }
    }

    private static Object invokeSocketMethod(LoxSocket socket, String name,
                                              Object[] args) {
        switch (name) {
        case "read":
            requireArity(args, 0, "read");
            return socket.read();
        case "read_bytes":
            requireArity(args, 1, "read_bytes");
            return socket.readBytesArg(args[0]);
        case "read_some":
            requireArity(args, 1, "read_some");
            return socket.readSomeArg(args[0]);
        case "readline":
            requireArity(args, 0, "readline");
            return socket.readline();
        case "readlines":
            requireArity(args, 0, "readlines");
            return socket.readlines();
        case "write":
            requireArity(args, 1, "write");
            socket.writeArg(args[0]);
            return null;
        case "writeline":
            requireArity(args, 1, "writeline");
            socket.writelineArg(args[0]);
            return null;
        case "close_write":
            requireArity(args, 0, "close_write");
            socket.closeWrite();
            return null;
        case "close":
            requireArity(args, 0, "close");
            socket.close();
            return null;
        default:
            throw new LoxError("Undefined method '" + name + "' on socket.");
        }
    }

    private static Object invokeServerMethod(LoxServer server, String name,
                                             Object[] args) {
        switch (name) {
        case "accept":
            requireArity(args, 0, "accept");
            return server.accept();
        case "port":
            requireArity(args, 0, "port");
            return server.port();
        case "close":
            requireArity(args, 0, "close");
            server.close();
            return null;
        default:
            throw new LoxError("Undefined method '" + name + "' on server.");
        }
    }

    private static Object invokeProcessMethod(LoxProcess process, String name,
                                              Object[] args) {
        switch (name) {
        case "read":
            requireArity(args, 0, "read");
            return process.read();
        case "read_bytes":
            requireArity(args, 1, "read_bytes");
            return process.readBytesArg(args[0]);
        case "readline":
            requireArity(args, 0, "readline");
            return process.readline();
        case "readlines":
            requireArity(args, 0, "readlines");
            return process.readlines();
        case "read_err":
            requireArity(args, 0, "read_err");
            return process.readErr();
        case "err_read_bytes":
            requireArity(args, 1, "err_read_bytes");
            return process.errReadBytesArg(args[0]);
        case "err_readline":
            requireArity(args, 0, "err_readline");
            return process.errReadline();
        case "err_readlines":
            requireArity(args, 0, "err_readlines");
            return process.errReadlines();
        case "write":
            requireArity(args, 1, "write");
            process.writeArg(args[0]);
            return null;
        case "writeline":
            requireArity(args, 1, "writeline");
            process.writelineArg(args[0]);
            return null;
        case "close_stdin":
            requireArity(args, 0, "close_stdin");
            process.closeStdin();
            return null;
        case "wait":
            requireArity(args, 0, "wait");
            return process.waitStatus();
        case "kill":
            requireArity(args, 0, "kill");
            process.kill();
            return null;
        case "pid":
            requireArity(args, 0, "pid");
            return process.pid();
        default:
            throw new LoxError("Undefined method '" + name + "' on process.");
        }
    }

    private static void requireArity(Object[] args, int arity, String method) {
        if (args.length != arity) {
            throw new LoxError("'" + method + "' expects " + arity +
                               " argument(s) but got " + args.length + ".");
        }
    }

    private static String checkStringArg(Object v, String method) {
        if (!(v instanceof String)) {
            throw new LoxError("'" + method + "' argument must be a string.");
        }
        return (String)v;
    }

    public static Object getSuper(Object superclassVal, String name,
                                  Object self) {
        LoxClosure method = ((LoxClass)superclassVal).findMethod(name);
        if (method == null) {
            throw new LoxError("Undefined property '" + name + "'.");
        }
        return new LoxBoundMethod(self, method);
    }

    public static Object superInvoke(Object superclassVal, String name,
                                     Object self, Object[] args) {
        LoxClosure method = ((LoxClass)superclassVal).findMethod(name);
        if (method == null) {
            throw new LoxError("Undefined property '" + name + "'.");
        }
        return method.callAsSelf(self, args);
    }

    // ------------------------------------------------------------------
    // print / stringify
    // ------------------------------------------------------------------

    // Lines that tasks on two workers print never mix inside one line
    // (spec/04-semantics.md, Ending).
    private static final Object PRINT_LOCK = new Object();

    public static void print(Object v) {
        String text = stringify(v);
        synchronized (PRINT_LOCK) {
            LoxRuntime.out.print(text);
            LoxRuntime.out.print('\n');
        }
    }

    // The STR opcode: canonical string form of v (the same text print shows),
    // dispatching __str__ on a user Instance through stringify.
    public static Object str(Object v) {
        return stringify(v);
    }

    // Matches src/object.h's kMaxStringifyDepth and src/object.cpp's
    // per-call DepthGuard: native counts nesting depth by incrementing on
    // every heap value it stringifies, not on nil/bool/number (which are
    // not heap objects there and never reach the guard) — so the check
    // below runs after those three branches, to land on the same boundary
    // per value shape.
    // The current depth is LoxTask.Owned.stringifyDepth.
    private static final int MAX_STRINGIFY_DEPTH = 200;

    public static String stringify(Object v) {
        if (v == null) {
            return "nil";
        }
        if (v instanceof Boolean) {
            return ((Boolean)v) ? "true" : "false";
        }
        // An Int prints its exact decimal digits, never through the Number
        // format (spec/03-types.md, Canonical String Representation).
        if (v instanceof Long) {
            return Long.toString((Long)v);
        }
        if (v instanceof Double) {
            return formatNumber((Double)v);
        }
        LoxTask.Owned owned = LoxWorker.current().owned();
        if (owned.stringifyDepth == MAX_STRINGIFY_DEPTH) {
            // A raw, valueless LoxError is uncatchable, even inside a
            // try/catch (spec/04-semantics.md's Halting Faults
            // section) — matching native's own fatal disposition here.
            throw new LoxError("Value nesting is too deep.");
        }
        owned.stringifyDepth++;
        try {
            return stringifyObj(v);
        } finally {
            owned.stringifyDepth--;
        }
    }

    private static String stringifyObj(Object v) {
        if (v instanceof String) {
            return (String)v;
        }
        if (v instanceof LoxClosure) {
            String name = ((LoxClosure)v).name;
            return (name == null) ? "<script>" : "<fn " + name + ">";
        }
        if (v instanceof LoxNative) {
            return "<native fn>";
        }
        if (v instanceof LoxBoundMethod) {
            return "<fn " + ((LoxBoundMethod)v).method.name + ">";
        }
        if (v instanceof LoxClass) {
            return ((LoxClass)v).name;
        }
        if (v instanceof LoxInstance) {
            // Must run before the generic "<Class> instance" form below: a
            // caught Error value is a plain LoxInstance under the hood (see
            // LoxRuntime.makeError), told apart only by its class's identity.
            LoxInstance inst = (LoxInstance)v;
            if (inst.klass == LoxRuntime.ERROR_CLASS) {
                return stringify(inst.fields.get("kind")) + ": "
                    + stringify(inst.fields.get("message"));
            }
            LoxClosure dunder = findDunder(v, "__str__");
            if (dunder != null) {
                // stringify runs in the runtime, not in a bytecode opcode: a
                // yield beneath __str__ cannot be captured.
                return checkStringResult(
                    invokeDunder(dunder, v, new Object[0]));
            }
            return inst.klass.name + " instance";
        }
        if (v instanceof LoxFile) {
            return "<file>";
        }
        if (v instanceof LoxSocket) {
            return "<socket>";
        }
        if (v instanceof LoxServer) {
            return "<server>";
        }
        if (v instanceof LoxProcess) {
            return "<process>";
        }
        if (v instanceof LoxCoroutine) {
            return "<coroutine>";
        }
        if (v instanceof LoxTask) {
            return "<task>";
        }
        if (v instanceof LoxIterator) {
            return "<iterator>";
        }
        if (v instanceof LoxList) {
            StringBuilder sb = new StringBuilder("[");
            List<Object> elements = ((LoxList)v).elements;
            for (int i = 0; i < elements.size(); i++) {
                if (i > 0) {
                    sb.append(", ");
                }
                sb.append(stringify(elements.get(i)));
            }
            return sb.append(']').toString();
        }
        if (v instanceof LoxMap) {
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (Map.Entry<Object, Object> e : ((LoxMap)v).entrySet()) {
                if (!first) {
                    sb.append(", ");
                }
                first = false;
                sb.append(stringify(e.getKey()))
                    .append(": ")
                    .append(stringify(e.getValue()));
            }
            return sb.append('}').toString();
        }
        if (v instanceof LoxEnumCtor) {
            LoxEnumCtor c = (LoxEnumCtor)v;
            return "<ctor " + c.enumName + "::" + c.ctorName + ">";
        }
        if (v instanceof LoxEnum) {
            LoxEnum e = (LoxEnum)v;
            StringBuilder sb = new StringBuilder(e.ctor.enumName)
                                   .append("::")
                                   .append(e.ctor.ctorName);
            if (e.payload.length > 0) {
                sb.append('(');
                for (int i = 0; i < e.payload.length; i++) {
                    if (i > 0) {
                        sb.append(", ");
                    }
                    sb.append(stringify(e.payload[i]));
                }
                sb.append(')');
            }
            return sb.toString();
        }
        throw new IllegalStateException("stringify: unrecognized value type " +
                                        v.getClass());
    }

    /**
     * The shortest decimal that round-trips to the same IEEE 754 double,
     * presented as ECMAScript Number::toString (radix 10) with Lox++'s
     * lower-case special-value names — see docs/decisions/number-print-format.md
     * and value.cpp's stringifyNumber.
     *
     * BigDecimal.valueOf reads Double.toString's locale-free digits. Java
     * appends ".0" when the value is integral, so the trailing zeros are
     * stripped back off and the scale gives the decimal point position.
     * Double.toString is not always the shortest form: where one digit
     * round-trips it can still return two (4.9e-324 for 5e-324), so a
     * two-digit result is checked against the one-digit neighbours.
     */
    static String formatNumber(double d) {
        if (Double.isNaN(d)) {
            // The sign bit of the NaN payload names the sign: an
            // indeterminate 0.0/0.0 on x86_64 carries a set sign bit, hence
            // "-nan" rather than "nan" (value.cpp's stringifyNumber does the
            // same with std::signbit).
            return (Double.doubleToRawLongBits(d) < 0) ? "-nan" : "nan";
        }
        if (Double.isInfinite(d)) {
            return (d > 0) ? "inf" : "-inf";
        }
        if (d == 0.0) {
            return "0"; // covers -0.0
        }
        boolean negative = d < 0;
        double mag = negative ? -d : d;

        BigDecimal bd = BigDecimal.valueOf(mag);
        BigInteger digitsInt = bd.unscaledValue();
        int scale = bd.scale();
        int stripped = 0;
        while (digitsInt.mod(BigInteger.TEN).signum() == 0) {
            digitsInt = digitsInt.divide(BigInteger.TEN);
            stripped++;
        }
        String digits = digitsInt.toString();
        int k = digits.length();
        int n = k - scale + stripped; // decimal point position, as in ECMAScript
        if (k == 2) {
            int lo = digits.charAt(0) - '0';
            BigDecimal exact = new BigDecimal(mag);
            BigDecimal best = null;
            for (int c = lo; c <= lo + 1; c++) {
                BigDecimal cand = BigDecimal.valueOf(c).scaleByPowerOfTen(n - 1);
                if (cand.doubleValue() == mag
                        && (best == null || cand.subtract(exact).abs()
                                .compareTo(best.subtract(exact).abs()) < 0)) {
                    best = cand;
                }
            }
            if (best != null) {
                BigDecimal norm = best.stripTrailingZeros();
                digits = norm.unscaledValue().toString();
                k = digits.length();
                n = k - norm.scale();
            }
        }

        StringBuilder sb = new StringBuilder();
        if (negative) {
            sb.append('-');
        }
        if (k <= n && n <= 21) {
            sb.append(digits);
            for (int i = n - k; i > 0; i--) {
                sb.append('0');
            }
        } else if (0 < n && n <= 21) {
            sb.append(digits, 0, n).append('.').append(digits, n, k);
        } else if (-6 < n && n <= 0) {
            sb.append("0.");
            for (int i = -n; i > 0; i--) {
                sb.append('0');
            }
            sb.append(digits);
        } else {
            sb.append(digits.charAt(0));
            if (k > 1) {
                sb.append('.').append(digits, 1, k);
            }
            sb.append('e');
            int sciExp = n - 1;
            if (sciExp >= 0) {
                sb.append('+');
            }
            sb.append(sciExp);
        }
        return sb.toString();
    }

    // ------------------------------------------------------------------
    // Deferred calls
    // ------------------------------------------------------------------

    /**
     * Run all deferred calls in LIFO order (most recently recorded first).
     * This is called at function exit points (before return, on fall-through,
     * and in exception handlers).
     *
     * The list is emptied as it runs, so this can be called multiple times
     * safely (e.g., in different exit paths from the same function).
     *
     * @param deferList a java.util.List of DeferredCall objects
     * @throws LoxError if a deferred call throws
     */
    public static void runDefers(Object deferList) {
        runDefers(deferList, null);
    }

    /**
     * Same as {@link #runDefers(Object)}, but for the exceptional exit path:
     * {@code propagating} is the fault this defer list is being drained for
     * (or null on the normal-return path, where no fault is propagating).
     * Only the generated exceptional-path handler knows which fault that
     * is, so it is the one caller that passes it in — see
     * {@link LoxClosure#replaceOverflowInFlight} for why identity, not a
     * value's own fields, is what must decide whether a replacement
     * continues the same unwind.
     *
     * @param deferList a java.util.List of DeferredCall objects
     * @param propagating the fault already unwinding through this defer
     *     list's frame, or null on the normal-return path
     * @throws LoxError if a deferred call throws
     */
    @SuppressWarnings("unchecked")
    public static void runDefers(Object deferList, LoxError propagating) {
        if (!(deferList instanceof java.util.List)) {
            return; // Not a list, nothing to do
        }
        java.util.List<Object> list = (java.util.List<Object>)deferList;

        // Run in LIFO order by repeatedly popping from the end
        while (!list.isEmpty()) {
            Object lastItem = list.remove(list.size() - 1);
            if (!(lastItem instanceof DeferredCall)) {
                continue; // Skip non-DeferredCall items
            }
            DeferredCall deferred = (DeferredCall)lastItem;

            // Invoke the deferred call
            if (deferred.callable == null) {
                throw new LoxError("Deferred call has null callable.");
            }
            if (deferred.args == null) {
                throw new LoxError("Deferred call has null args array.");
            }
            // Native's own runDefers (src/vm.cpp) accepts only BoundMethod,
            // Closure, Native and BoundNative; a LoxClass or LoxEnumCtor
            // callable is fatal there, even though both implement
            // LoxCallable and would otherwise go through call()'s ordinary
            // catchable NotCallableError path. This runtime represents a
            // native BoundNative as a plain LoxNative (see LoxMap/LoxFile
            // GET_PROPERTY), so LoxNative covers both.
            if (!(deferred.callable instanceof LoxClosure ||
                    deferred.callable instanceof LoxNative ||
                    deferred.callable instanceof LoxBoundMethod)) {
                throw new LoxError("Deferred callable has unexpected type.");
            }
            try {
                // A defer drain is a host frame: a yield inside a deferred
                // call cannot be captured, matching native's own refusal
                // (Runtime::runPushedFrameToCompletion).
                enterCallback();
                try {
                    call(deferred.callable, deferred.args);
                } finally {
                    exitCallback();
                }
            } catch (LoxError replacement) {
                // spec/04-semantics.md defer Statement step 5: this
                // deferred call's own throw, uncaught within it, replaces
                // whatever fault was already propagating through the frame
                // this defer list belongs to. Tell the guard only when
                // `propagating` names the exact fault this replacement
                // supersedes; a defer that throws on a normal return (no
                // fault propagating) or that replaces some other, unrelated
                // fault must never touch a stack-overflow unwind in
                // progress.
                if (propagating != null) {
                    LoxClosure.replaceOverflowInFlight(propagating, replacement);
                }
                throw replacement;
            }
        }
    }
}
