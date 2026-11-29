/**
 * The container gate behind each `loxpp_gate` scope.
 *
 * A scope is one image plus one script: the image carries the toolchain, and
 * the script builds the tree and runs the checks CI's own job runs for that
 * backend. The scopes live here, outside the extension, so the drift test in
 * gate-scopes.test.ts can import them without loading the pi extension API.
 *
 * The script text is not a copy of CI's YAML by hand-count alone: the test
 * compares every step of the `qbe` scope against the `QBE toolchain` job of
 * .github/workflows/ci.yml, command for command, so a step CI gains, loses,
 * or changes fails the test instead of the next QBE node's checkpoint.
 */

export const GATE_SCOPES = ["native", "backend", "qbe"] as const;
export type GateScope = (typeof GATE_SCOPES)[number];

/** The image each scope runs in. `gateImageBuildCommand` builds any of them. */
export const GATE_IMAGES: Record<GateScope, string> = {
  native: "loxpp-dev-env",
  backend: "loxpp-dev-env-managed",
  qbe: "loxpp-dev-qbe",
};

/** The Dockerfile stage each scope's image comes from. */
export const GATE_IMAGE_TARGETS: Record<GateScope, string> = {
  native: "dev",
  backend: "dev-managed",
  qbe: "dev-qbe",
};

/** The command that builds one scope's image, as AGENTS.md's task loop does. */
export function gateImageBuildCommand(scope: GateScope): string {
  return `podman build --target ${GATE_IMAGE_TARGETS[scope]} -t ${GATE_IMAGES[scope]} .`;
}

/**
 * The preflight failure for a missing image. The message carries the build
 * command itself, from the scope: a node reads it from the tool result and
 * does not have to find a document that names its image.
 */
export function missingImageMessage(scope: GateScope): string {
  return `The ${GATE_IMAGES[scope]} image is missing. Run \`${gateImageBuildCommand(scope)}\`, then re-run the gate.`;
}

// A debug gate must configure from a cache that no other scope wrote, because
// the debug preset and the release preset disagree about more than the build
// type: release pins LOXPP_DEBUG_PRINT_CODE and LOXPP_DEBUG_TRACE_EXECUTION to
// OFF, and debug leaves both to CMakeLists.txt's default for a Debug build
// (ON). A cached OFF outlives the switch back to Debug, so a native gate that
// follows a backend or qbe gate builds a traced-off Debug build with ASan. That
// is a configuration CI never runs, and it changes which tests run: the checks
// that skip themselves on a traced build instead run and hit their timeouts
// (#896).
//
// The build directory goes rather than the two flags being listed: a list is a
// second copy of the presets, and the next option a preset pins would slip
// through it. A directory no scope wrote is the cache CI's fresh checkout
// configures, whatever the presets say.
const NATIVE_CONFIGURE = `rm -rf build
cmake --preset debug`;

const NATIVE_SCRIPT = `set -e
cd /workspace
${NATIVE_CONFIGURE}
cmake --build build
ctest --test-dir build --output-on-failure -j$(nproc)`;

// The debug preset's sanitizer flags live in CMAKE_CXX_FLAGS, which the
// release preset does not set. A cache written by an earlier debug gate in the
// same build/ therefore survives `cmake --preset release`, and every object
// keeps -fsanitize=address,undefined while the release linker flags lose the
// sanitizer runtime: a QBE program's own plain `cc` link then fails on undefined
// __asan_* symbols. Clear the value so a release gate is a release build no
// matter which gate configured the directory first.
const RELEASE_CONFIGURE = `cmake --preset release -DCMAKE_CXX_FLAGS=`;

const BACKEND_SCRIPT = `set -e
cd /workspace
tools/build_lox_rt.sh
tools/check_managed_toolchains.sh
${RELEASE_CONFIGURE}
cmake --build build
ctest --test-dir build --output-on-failure -j$(nproc)
# The differential phase is the one value this gate cannot guess: it needs a
# native binary, a runner, and a corpus. CI's "JVM differential suite -
# probes" step is the reference. A node on another managed backend adds its
# own runner line here rather than replacing this one (#855).
python3 tools/diff_runtimes.py build/loxpp tools/loxpp_jvm.sh \\
  test/translation-probes/ test/translation-probes/jvm-only/ \\
  --xfail tools/spec-probe-xfail/jvm.txt \\
  --oracle-xfail tools/spec-probe-xfail/native.txt`;

/**
 * The steps of CI's `QBE toolchain` job, in the job's own order, with the
 * build prefix of each step lifted out: the gate builds once, before the
 * steps. Each step's name is the CI step's name, and its environment is the
 * `-e` set of the CI step's container run, so the drift test compares the
 * two lists position by position, command for command.
 *
 * The build is the release preset, because a debug build's output carries
 * LOXPP_DEBUG_PRINT_CODE's bytecode trace and every comparison with the
 * QBE-compiled binary would then "diverge" (AGENTS.md, task loop).
 */
export interface QbeGateStep {
  name: string;
  /**
   * The environment the job's container run sets for this step. The gate
   * exports it before the step and unsets it after: CI starts every step in a
   * fresh container, and the gate's single shell must do the same by hand.
   */
  env?: Readonly<Record<string, string>>;
  /** The step's commands, without CI's build prefix. */
  script: string;
}

/**
 * One step's text inside the gate script: the step's environment, its
 * commands, and the environment restored, so the step after it starts from
 * the clean environment a fresh CI container has.
 */
export function qbeStepText(step: QbeGateStep): string {
  const env = Object.entries(step.env ?? {});
  return [
    ...env.map(([key, value]) => `export ${key}=${value}`),
    step.script,
    ...env.map(([key]) => `unset ${key}`),
  ].join("\n");
}

export const QBE_GATE_STEPS: readonly QbeGateStep[] = [
  {
    name: "Check QBE toolchain",
    script: `tools/check_qbe_toolchain.sh`,
  },
  {
    name: "Check libloxrt.a + startup (S2)",
    script: `tools/check_qbe_libloxrt.sh`,
  },
  {
    name: "Check straight-line code and jumps (S3)",
    script: `tools/check_qbe_s3_straight_line.sh`,
  },
  {
    name: "Check calls and closures (S4)",
    script: `tools/check_qbe_s4_calls_closures.sh`,
  },
  {
    name: "Check the rest of the language (S5)",
    script: `tools/check_qbe_s5_rest_of_language.sh`,
  },
  {
    name: "Check errors (S6)",
    script: `tools/check_qbe_s6_errors.sh`,
  },
  {
    name: "Check the fault table - QBE",
    script: `python3 tools/check_fault_table.py --consumers qbe`,
  },
  {
    name: "Check QBE probes (S7)",
    script: `tools/check_qbe_probes.sh`,
  },
  {
    name: "Check spec probes - QBE",
    script: `python3 tools/check_spec_probes.py tools/loxpp_qbe.sh test/translation-probes/ --xfail tools/spec-probe-xfail/qbe.txt`,
  },
  {
    name: "QBE differential suite - compile errors",
    script: `python3 tools/diff_runtimes.py build/loxpp tools/loxpp_qbe.sh \\
  test/compile-errors/ --compile-errors`,
  },
  {
    name: "Check print lines of two workers - QBE",
    script: `python3 tools/check_print_lines.py tools/loxpp_qbe.sh`,
  },
  {
    name: "Check register promotion under stress GC (S8)",
    script: `tools/check_qbe_s8_promotion.sh`,
  },
  {
    name: "QBE differential suite - full example corpus",
    // LOXPP_GC unset: the QBE runner must run the default collector. The
    // container starts without it, and the stw step below unsets its own.
    script: `python3 tools/check_gc_collector_runs.py tools/loxpp_qbe.sh incremental
python3 tools/diff_runtimes.py build/loxpp tools/loxpp_qbe.sh examples/`,
  },
  {
    name: "QBE with the stw collector",
    env: { LOXPP_GC: "stw" },
    script: `python3 tools/check_gc_collector_runs.py tools/loxpp_qbe.sh stw
python3 tools/diff_runtimes.py build/loxpp tools/loxpp_qbe.sh examples/
tools/check_qbe_s8_promotion.sh`,
  },
  {
    name: "--target qbe front end - standalone binary",
    // Compile to a standalone executable, DELETE the source, and run the
    // executable without it. Deleting the source is the point: an
    // implementation that reads the .lox at run time by path passes a test
    // that leaves the source in place.
    script: `src=$(mktemp -d)
cp examples/fibonacci.lox "$src/prog.lox"
build/loxpp --target qbe -o /tmp/standalone "$src/prog.lox"
rm -rf "$src"
native=$(build/loxpp examples/fibonacci.lox)
moved=$(cd /tmp && ./standalone)
if [ "$native" != "$moved" ]; then
  echo "standalone output differs from native" >&2
  exit 1
fi
printf "print args();" > /tmp/args.lox
build/loxpp --target qbe -o /tmp/argbin /tmp/args.lox
rm -f /tmp/args.lox
got=$(/tmp/argbin alpha beta)
if [ "$got" != "[alpha, beta]" ]; then
  echo "args() mismatch: expected [alpha, beta], got $got" >&2
  exit 1
fi
echo "OK: standalone binary embeds its source and exposes args()"`,
  },
  {
    name: "QBE differential suite - full example corpus through the self-hosted interpreter",
    env: { LANGUAGE: "LOXPP" },
    // bench_jump_table.lox is left out by name, not through an exclusion
    // file: a 5,000,000-iteration microbenchmark, interpreted twice over,
    // does not finish inside this step's timeout on either side — measured,
    // not a QBE defect.
    script: `files=$(find examples -maxdepth 1 -name "*.lox" ! -name "bench_jump_table.lox" | sort)
python3 tools/diff_runtimes.py bootstrap/lox_wrapper.sh \\
  tools/loxpp_qbe_bootstrap.sh $files --timeout 60`,
  },
  {
    name: "QBE bootstrap wrapper exits with stdin open",
    script: `python3 tools/check_bootstrap_stdin_exit.py tools/loxpp_qbe_bootstrap.sh`,
  },
  {
    name: "QBE differential suite - bootstrap wrapper NUL and last-line probes",
    env: { LANGUAGE: "LOXPP" },
    script: `python3 tools/diff_runtimes.py build/loxpp tools/loxpp_qbe_bootstrap.sh \\
  test/translation-probes/32_string_nul.lox \\
  test/translation-probes/56_file_nul.lox \\
  test/translation-probes/bootstrap-only/stdout_no_trailing_newline.lox \\
  --timeout 300
if LOXPP_BIN=/nonexistent tools/loxpp_qbe_bootstrap.sh \\
    test/translation-probes/32_string_nul.lox >/dev/null 2>&1; then
  echo "the QBE bootstrap wrapper exited 0 when its host failed" >&2
  exit 1
fi`,
  },
];

const QBE_SCRIPT = `set -e
cd /workspace
${RELEASE_CONFIGURE}
cmake --build build
${QBE_GATE_STEPS.map(qbeStepText).join("\n")}`;

const SCRIPTS: Record<GateScope, string> = {
  native: NATIVE_SCRIPT,
  backend: BACKEND_SCRIPT,
  qbe: QBE_SCRIPT,
};

/** The image and the bash script one gate run executes. */
export function gatePlan(scope: GateScope): { image: string; script: string } {
  return { image: GATE_IMAGES[scope], script: SCRIPTS[scope] };
}
