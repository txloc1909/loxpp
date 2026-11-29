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

/** One line of the job, without its indentation, with its number in ci.yml. */
interface Line {
  no: number;
  indent: number;
  text: string;
}

interface CiStep {
  /** The step's `name:`, or its `uses:` when the step has no name. */
  name: string;
  /** The body of the step's `run: |` block; undefined when the step has none. */
  run: string | undefined;
}

/** The `qbe-toolchain` job's own lines, up to the next top-level job key. */
function qbeJob(): Line[] {
  const lines = CI.split("\n");
  const start = lines.findIndex((line) => /^ {2}qbe-toolchain:\s*$/.test(line));
  assert.notEqual(start, -1, "ci.yml has no qbe-toolchain job");
  const end = lines.findIndex((line, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line));
  return lines
    .slice(start, end === -1 ? undefined : end)
    .map((raw, i) => ({ no: start + i + 1, indent: raw.length - raw.trimStart().length, text: raw.trim() }))
    .filter((line) => line.text !== "" && !line.text.startsWith("#"));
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

/** A block scalar's header: `|`, `>-`, `|2`, and so on. */
const BLOCK_HEADER = /^[|>][+-]?\d*$/;

/** One key of a step, with the value lines under it. */
interface StepKey {
  name: string;
  /** The value on the key's own line. */
  inline: string;
  /** The lines below the key, indented deeper than it. */
  below: string[];
}

/** A key's whole value, in whichever form the YAML wrote it. */
function keyValue(key: StepKey): string {
  const lines = BLOCK_HEADER.test(key.inline) ? key.below : [key.inline, ...key.below];
  return lines.map((line) => line.trim()).join("\n").trim();
}

/**
 * The job's steps in order, each with the value of its `run:` key. A step
 * that only uses an action keeps its `uses:` as its name, so a check step the
 * job gains is visible wherever it sits, including before the image build.
 *
 * Every line of the job falls in exactly one class: a job key, the `steps:`
 * key, a step's list item, a step key, or a value line under a key. Indentation
 * decides, not a fixed column, so a step whose list item is a lone `-` with
 * its keys at any deeper indent reads as the same step. A line that fits no
 * class fails here with its line number, instead of reading as a boundary the
 * test does not compare (#881).
 */
function ciSteps(job: Line[]): CiStep[] {
  const fail = (line: Line, why: string): never =>
    assert.fail(`ci.yml:${line.no}: ${why}: ${line.text}`);

  const steps: CiStep[] = [];
  let i = 0;
  // The job's own name at 2 spaces and its settings at 4, `steps:` among them.
  for (; i < job.length && job[i].indent < 6; i += 1) {
    const line = job[i];
    if ((line.indent !== 2 && line.indent !== 4) || !/^[A-Za-z0-9_-]+ *:/.test(line.text)) {
      fail(line, "a job line is not a job key");
    }
  }

  while (i < job.length) {
    const start = job[i];
    if (!(start.text === "-" || start.text.startsWith("- "))) {
      fail(start, "a line at the step indent is not a list item");
    }
    const inline = start.text === "-" ? "" : start.text.slice(2);
    // The step runs to the next list item at the same indent; a deeper list
    // item is a value of a key (`with:` can hold a list).
    let j = i + 1;
    while (j < job.length && !(job[j].indent === start.indent && /^-($| )/.test(job[j].text))) j += 1;
    const content = job.slice(i + 1, j);
    // The keys of a step sit at one indent: the item's own indent plus two
    // when the first key is on the item line, and the shallowest content
    // indent when it is not.
    const keyIndent = inline !== "" ? start.indent + 2 : Math.min(...content.map((line) => line.indent));
    assert.ok(Number.isFinite(keyIndent), `ci.yml:${start.no}: the step has no keys`);

    const keys: StepKey[] = [];
    const keyLines: Line[] = inline === "" ? content : [{ ...start, indent: keyIndent, text: inline }, ...content];
    for (const line of keyLines) {
      if (line.indent > keyIndent) {
        assert.ok(keys.length > 0, `ci.yml:${line.no}: a value line has no key above it`);
        keys[keys.length - 1].below.push(line.text);
        continue;
      }
      if (line.indent !== keyIndent) fail(line, `a step line is indented less than the step's keys`);
      const key = /^([A-Za-z0-9_-]+) *:(.*)$/.exec(line.text);
      if (key === null || !STEP_KEYS.has(key[1])) fail(line, "a step line is not a key this parser models");
      keys.push({ name: key[1], inline: key[2].trim(), below: [] });
    }

    const name = keys.find((key) => key.name === "name") ?? keys.find((key) => key.name === "uses");
    assert.ok(name, `ci.yml:${start.no}: a step has neither a name nor a uses key`);
    const run = keys.find((key) => key.name === "run");
    // A step with no `run` key runs nothing. Every form of the key counts,
    // and `containerRun` finds the script inside it (#881).
    const runText = run === undefined ? "" : keyValue(run);
    steps.push({ name: keyValue(name), run: runText === "" ? undefined : runText });
    i = j;
  }
  return steps;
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
