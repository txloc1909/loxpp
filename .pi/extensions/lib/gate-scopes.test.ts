/**
 * Tests for the gate scopes. Run with:
 *   node --test .pi/extensions/lib/gate-scopes.test.ts
 *
 * The `qbe` scope exists so a QBE node's checkpoint is one gate run instead
 * of a hand-copied list of CI steps. A copy drifts: a step CI gains is missing
 * from the copy, and the gap shows only after the merge. The first two tests
 * compare the scope against CI's own `QBE toolchain` job, so the two cannot
 * disagree without failing here. The comparison is command for command, not
 * script names: a step whose script is right but whose argument changed is a
 * drift that passes the gate and fails CI after the merge (#880). Every step
 * of the job that runs something is compared, wherever it sits in the job
 * (#881).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { GATE_IMAGES, GATE_IMAGE_TARGETS, QBE_GATE_STEPS, gateImageBuildCommand, gatePlan, missingImageMessage, qbeStepText } from "./gate-scopes.ts";

const CI_PATH = path.join(import.meta.dirname, "../../../.github/workflows/ci.yml");
const CI = readFileSync(CI_PATH, "utf8");
const DOCKERFILE_PATH = path.join(import.meta.dirname, "../../../Dockerfile");

interface CiStep {
  /** The step's `name:`, or its `uses:` when the step has no name. */
  name: string;
  /** The body of the step's `run: |` block; undefined when the step has none. */
  run: string | undefined;
}

/** The `qbe-toolchain` job's own text, up to the next top-level job key. */
function qbeJob(): string {
  const lines = CI.split("\n");
  const start = lines.findIndex((line) => /^ {2}qbe-toolchain:\s*$/.test(line));
  assert.notEqual(start, -1, "ci.yml has no qbe-toolchain job");
  const end = lines.findIndex((line, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

/**
 * The step keys this parser models. A step key it does not model fails the
 * test instead of reading as a step with nothing to run: the explicit-key
 * spelling (`? run`) and a quoted key are valid YAML, and a step before the
 * image build that uses one would otherwise pass unseen (#881).
 */
const STEP_KEYS = new Set([
  "name",
  "uses",
  "with",
  "run",
  "if",
  "env",
  "shell",
  "working-directory",
  "id",
  "continue-on-error",
  "timeout-minutes",
]);

/**
 * The job's steps in order, each with the body of its `run:` block. A step
 * that only uses an action keeps its `uses:` as its name, so a check step the
 * job gains is visible wherever it sits, including before the image build.
 */
function ciSteps(job: string): CiStep[] {
  return job
    .split(/^ {6}- /m)
    .slice(1)
    .map((chunk) => {
      const [first, ...rest] = chunk.split("\n");
      const name = /^name: (.*)$/.exec(first) ?? /^uses: (.*)$/.exec(first);
      assert.ok(name, `a step line is neither "name:" nor "uses:": ${first}`);
      for (const line of rest) {
        if (!/^ {8}[^ #]/.test(line)) continue;
        const key = /^ {8}([A-Za-z0-9_-]+) *:/.exec(line);
        assert.ok(
          key !== null && STEP_KEYS.has(key[1]),
          `a step line is not a key this parser models: ${line.trim()}`,
        );
      }
      // Every form of `run:` counts as running something: an inline value, a
      // block scalar (`run: |`), and a value on the line below the key. The
      // whole value is kept, whatever its form, and the step's script is
      // found inside it. A step before the image build is only a step that
      // runs nothing when it has no `run:` key at all (#881).
      const runAt = rest.findIndex((line) => /^ {8}run *:/.test(line));
      if (runAt === -1) return { name: name[1].trim(), run: undefined };
      const body: string[] = [];
      for (const line of rest.slice(runAt + 1)) {
        // The value sits below its key at 10 spaces or deeper. The first line
        // that is not ends the step, so the prose comments above the next step
        // never join the script.
        if (line.trim() !== "" && !/^ {10,}/.test(line)) break;
        body.push(line.trim());
      }
      const value = [rest[runAt].replace(/^ {8}run *:/, "").trim(), ...body].join("\n").trim();
      return { name: name[1].trim(), run: value === "" ? undefined : value };
    });
}

/**
 * The container run of a step: the `-e K=V` values it sets, and the script it
 * passes to `bash -c`. The script is the last thing in the step's run value,
 * so it runs from `bash -c` to the closing quote, in whatever form the `run:`
 * key wrote its value.
 */
function containerRun(run: string): { env: Record<string, string>; script: string } {
  const env: Record<string, string> = {};
  for (const match of run.matchAll(/(?:^|\s)-e\s+([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g)) {
    env[match[1]] = match[2];
  }
  const at = run.indexOf("bash -c ");
  assert.notEqual(at, -1, `a step's run value has no bash -c script:\n${run}`);
  const quoted = run.slice(at + "bash -c ".length).trim();
  const quote = quoted[0];
  assert.ok(quote === '"' || quote === "'", `a bash -c script starts with ${quote}, not a quote`);
  const end = quoted.lastIndexOf(quote);
  assert.ok(end > 0, "a bash -c script closes its own quote");
  const inner = quoted.slice(1, end);
  // CI escapes a double-quoted script for the shell, so `\$(nproc)` reaches
  // the container as `$(nproc)`. A single-quoted script carries no escapes.
  return { env, script: quote === '"' ? inner.replace(/\\\$/g, "$") : inner };
}

/**
 * A step's commands, one per entry, after the normalisations the gate makes
 * on purpose:
 *
 *   - the job's build prefix moves above every step, because the gate builds
 *     once (`cmake --preset release`, `cmake --build build ... -j$(nproc)`);
 *   - `set -e` comes from the gate's own first line;
 *   - `&&` and a line break both separate two commands, because `set -e`
 *     stops the run at the first failure exactly as `&&` does;
 *   - a trailing backslash joins the next line, as the shell joins it, and
 *     the indentation of the joined line goes with it.
 *
 * Everything else is compared, so an argument, a corpus path, or a flag that
 * one side changes fails the comparison.
 */
function commands(script: string): string[] {
  const lines = script
    .replace(/ *\\\n\s*/g, " ")
    .split(/\n|&&/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && line !== "set -e");
  let start = 0;
  while (start < lines.length && /^cmake --(preset release|build build)\b/.test(lines[start])) {
    start += 1;
  }
  return lines.slice(start);
}

test("the qbe scope runs CI's QBE toolchain steps, command for command", () => {
  const steps = ciSteps(qbeJob());
  const imageAt = steps.findIndex((step) => step.name === "Build dev-qbe image");
  assert.notEqual(imageAt, -1, "the QBE job builds its own image step first");

  // The gate's list starts at the image build, so a check step placed above it
  // would be compared by nothing. The job's steps there must run nothing: they
  // are the checkout and buildx steps today (#881).
  for (const step of steps.slice(0, imageAt)) {
    assert.equal(step.run, undefined, `CI's "${step.name}" step runs something before the image build`);
  }

  const jobSteps = steps.slice(imageAt + 1);
  assert.equal(
    QBE_GATE_STEPS.length,
    jobSteps.length,
    `the qbe scope has ${QBE_GATE_STEPS.length} steps, CI's QBE job has ${jobSteps.length}`,
  );
  QBE_GATE_STEPS.forEach((gateStep, i) => {
    const ciStep = jobSteps[i];
    assert.equal(gateStep.name, ciStep.name, `step ${i} is not the CI step at that position`);
    assert.ok(ciStep.run, `CI's "${ciStep.name}" step runs nothing`);
    const ci = containerRun(ciStep.run);
    assert.deepEqual(
      gateStep.env ?? {},
      ci.env,
      `step "${ciStep.name}" sets a different environment than CI`,
    );
    assert.deepEqual(commands(gateStep.script), commands(ci.script), `step "${ciStep.name}" runs different commands than CI`);
  });
});

test("the qbe plan names the QBE image, the release preset, and every step", () => {
  const plan = gatePlan("qbe");
  assert.equal(plan.image, "loxpp-dev-qbe");
  assert.equal(GATE_IMAGES.qbe, plan.image, "the preflight image is the image the gate runs");

  const head = "set -e\ncd /workspace\ncmake --preset release -DCMAKE_CXX_FLAGS=\ncmake --build build\n";
  assert.ok(plan.script.startsWith(head), "the qbe gate builds release before it checks");

  // One build ahead of the steps covers every target CI builds per step, so a
  // step's checkpoint driver (qbe_emit_probe, qbe_emit_program) is present.
  let at = head.length;
  for (const step of QBE_GATE_STEPS) {
    const text = qbeStepText(step);
    const found = plan.script.indexOf(text, at);
    assert.notEqual(found, -1, `the qbe gate omits step "${step.name}"`);
    at = found + text.length;
  }
});

test("a step's environment does not leak into the step after it", () => {
  // CI starts every step in a fresh container. The gate runs one shell, so a
  // step's `-e` value must be unset again or the next step inherits it: the
  // stw collector would then colour every step that follows it.
  for (const step of QBE_GATE_STEPS) {
    const env = Object.entries(step.env ?? {});
    const head = env.map(([key, value]) => `export ${key}=${value}`);
    const tail = env.map(([key]) => `unset ${key}`);
    const lines = qbeStepText(step).split("\n");
    assert.deepEqual(lines.slice(0, head.length), head, `step "${step.name}" does not export its environment first`);
    assert.deepEqual(
      tail.length === 0 ? [] : lines.slice(-tail.length),
      tail,
      `step "${step.name}" does not restore its environment last`,
    );
    assert.deepEqual(
      lines.slice(head.length, lines.length - tail.length),
      step.script.split("\n"),
      `step "${step.name}" changes its own text with the environment around it`,
    );
  }

  // The stw collector is the one step whose value another step could inherit
  // and the check would still pass: its own step proves the runner honors
  // LOXPP_GC=stw either way. The gate's own text must therefore clear it
  // before the step that follows.
  const script = gatePlan("qbe").script;
  const stwAt = script.indexOf("export LOXPP_GC=stw");
  const unsetAt = script.indexOf("unset LOXPP_GC");
  const nextStepAt = script.indexOf("src=$(mktemp -d)");
  assert.notEqual(stwAt, -1, "the qbe gate sets LOXPP_GC for the stw step");
  assert.ok(stwAt < unsetAt, "the qbe gate clears LOXPP_GC after the stw step");
  assert.ok(unsetAt < nextStepAt, "the step after the stw step runs without LOXPP_GC");
});

test("a release scope clears a cached debug sanitizer flag", () => {
  // AGENTS.md's task loop builds the debug preset first, so a release gate in
  // the same worktree sees a build/ the debug preset configured. The debug
  // preset's -fsanitize=address,undefined lives in CMAKE_CXX_FLAGS, which the
  // release preset does not set, so it survives the reconfigure; the QBE
  // program's own plain `cc` link then fails on undefined __asan_* symbols.
  for (const scope of ["backend", "qbe"] as const) {
    const configure = gatePlan(scope)
      .script.split("\n")
      .find((line) => line.startsWith("cmake --preset release"));
    assert.ok(configure, `${scope} configures the release preset`);
    assert.match(configure, /-DCMAKE_CXX_FLAGS=$/, `${scope} clears the cached sanitizer flags`);
  }
});

test("a debug scope discards any configure another scope wrote", () => {
  // The release preset pins LOXPP_DEBUG_PRINT_CODE and
  // LOXPP_DEBUG_TRACE_EXECUTION to OFF, and the debug preset leaves both to
  // CMakeLists.txt's Debug default of ON, so a cached OFF wins over the
  // fresh configure CI's debug leg makes in a checkout with no build/. A native
  // gate after a backend or qbe gate in one worktree then builds a traced-off
  // Debug build with ASan and runs the tests that skip on a traced build.
  const lines = gatePlan("native").script.split("\n").map((line) => line.trim());
  const configure = lines.findIndex((line) => line === "cmake --preset debug");
  assert.notEqual(configure, -1, "the native scope configures the debug preset");

  const discard = lines.indexOf("rm -rf build");
  assert.notEqual(discard, -1, "the native scope removes the build directory first");
  // No cmake command may run before the removal, or a cache would be written
  // again ahead of it.
  const firstCmake = lines.findIndex((line) => /\bcmake\b/.test(line));
  assert.notEqual(firstCmake, -1, "the native scope runs cmake");
  assert.ok(discard < firstCmake, "the build directory goes before any configure or build");
});

test("a missing image names the command that builds that scope's image", () => {
  // A fresh QBE node's first gate run fails here. A pointer to a document that
  // does not name its image leaves it to guess, so the message carries the
  // command itself, and the test holds the command to the Dockerfile stage the
  // image really comes from (#882).
  const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
  const targets = (["native", "backend", "qbe"] as const).map((scope) => GATE_IMAGE_TARGETS[scope]);
  assert.equal(
    new Set(targets).size,
    targets.length,
    "two scopes build from one Dockerfile stage, so one of them gets the wrong toolchain",
  );
  for (const scope of ["native", "backend", "qbe"] as const) {
    const target = GATE_IMAGE_TARGETS[scope];
    const image = GATE_IMAGES[scope];
    const command = gateImageBuildCommand(scope);
    assert.equal(command, `podman build --target ${target} -t ${image} .`);
    assert.match(dockerfile, new RegExp(`^FROM .* AS ${target}$`, "m"), `${scope}'s target is not a Dockerfile stage`);

    const message = missingImageMessage(scope);
    assert.ok(message.includes(image), `${scope}'s message does not name its own image`);
    assert.ok(message.includes(command), `${scope}'s message does not name the command that builds its image`);
    for (const other of ["native", "backend", "qbe"] as const) {
      if (other === scope) continue;
      // Named as a whole image, not as a prefix: loxpp-dev-env is a prefix of
      // loxpp-dev-env-managed.
      const otherImage = GATE_IMAGES[other];
      assert.doesNotMatch(
        message,
        new RegExp(`(^|[^A-Za-z0-9_-])${otherImage}($|[^A-Za-z0-9_-])`),
        `${scope}'s message names ${other}'s image`,
      );
    }
  }
});

test("the other scopes keep the image and the differential line they had", () => {
  // The backend scope's diff line is the #855 fix: a managed backend names its
  // own runner there. Moving the scopes into a module must not drop it.
  const backend = gatePlan("backend");
  assert.equal(backend.image, "loxpp-dev-env-managed");
  assert.match(backend.script, /tools\/loxpp_jvm\.sh/);
  assert.match(backend.script, /tools\/diff_runtimes\.py/);

  const native = gatePlan("native");
  assert.equal(native.image, "loxpp-dev-env");
  assert.match(native.script, /cmake --preset debug/);
  assert.match(native.script, /ctest --test-dir build/);
});
