/**
 * Tests for the gate wrapper: one `podman run` client, watched by a script.
 *
 * The fake `podman` models the two facts measured on podman 6.1.4: the
 * container outlives a killed client, and only a removal ends it. Its `run`
 * keeps a marker file while the container lives, and its `rm` deletes it, so a
 * marker that survives is a container that nobody ended.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { buildGateScript, gateContainerName, gateFailureNote, gateRunArgv } from "./gate-run.ts";
import { startTimeOf } from "./parent-identity.ts";
import { shellQuote, WATCHDOG_MARKER } from "./watchdog.ts";

const WATCH = { pollS: 0.05, graceS: 0.3 };
const TIMEOUT_MS = 8000;

/** The dirs that exist, so a box made outside `withBox` fails the file. */
const liveDirs = new Set<string>();

const FAKE_PODMAN = `#!/bin/sh
# One log line per call: the gate script argument carries newlines of its own.
flat=$(printf '%s' "$*" | tr '\n' ' ')
case "$1" in
  --version) echo "podman version 6.1.4"; exit 0 ;;
  image) exit 0 ;;
  rm)
    printf '%s\\n' "$flat" >> "$FAKE_LOG"
    if [ -n "\${FAKE_RM_FAIL:-}" ]; then exit 1; fi
    n=$(cat "$FAKE_RMCOUNT" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "$FAKE_RMCOUNT"
    if [ -n "\${FAKE_RM_NOOP_FIRST:-}" ] && [ "$n" -le "$FAKE_RM_NOOP_FIRST" ]; then exit 0; fi
    rm -f "$FAKE_MARKER"
    exit 0 ;;
  run)
    printf '%s\\n' "$flat" >> "$FAKE_LOG"
    # The shell's own pid, and not an environment value: node passes an
    # environment value through untouched, so a box that set the two dollar
    # signs in its environment would give this shell those two characters
    # instead of its pid, and the tests that watch the client end would then
    # wait on a value that is not a pid.
    #
    # The rename is what makes the file's existence mean that the pid has
    # landed: a case waits for this file to appear and then reads it, so a file
    # that existed while it was still empty would fail that read at random.
    printf '%s\\n' "$$" > "$FAKE_PIDFILE.new"
    mv "$FAKE_PIDFILE.new" "$FAKE_PIDFILE"
    : > "$FAKE_MARKER"
    printf '%s\\n' "\${FAKE_OUT:-gate output}"
    [ -n "\${FAKE_IGNORE_TERM:-}" ] && trap '' TERM
    if [ -n "\${FAKE_SELF_EXIT:-}" ]; then
      sleep "\${FAKE_SELF_EXIT}"
      printf '%s\\n' "\${FAKE_ERR:-}" >&2
      exit "\${FAKE_CODE:-0}"
    fi
    i=0
    while [ -e "$FAKE_MARKER" ] && [ "$i" -lt 1200 ]; do i=$((i + 1)); sleep 0.05; done
    exit "\${FAKE_CODE:-0}" ;;
esac
exit 1
`;

interface Box {
  dir: string;
  env: Record<string, string>;
  script: string;
  marker: string;
  log: string;
  name: string;
  /** The run wrappers this test started, in the order it started them. */
  procs: ChildProcess[];
  /** The stand-in parents, which hold this process open until they are killed. */
  parents: ChildProcess[];
}

async function box(extra: Record<string, string> = {}): Promise<Box> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "loxpp-gate-run-"));
  liveDirs.add(dir);
  const bin = path.join(dir, "bin");
  await fs.promises.mkdir(bin);
  await fs.promises.writeFile(path.join(bin, "podman"), FAKE_PODMAN, { mode: 0o700 });
  const marker = path.join(dir, "container");
  const log = path.join(dir, "calls.log");
  const pidfile = path.join(dir, "client.pid");
  const rmcount = path.join(dir, "rm.count");
  const name = gateContainerName(process.pid, "deadbeef");
  const script = buildGateScript({
    argv: gateRunArgv({ image: "loxpp-dev-env", cwd: dir, name, script: "set -e\ncd /workspace" }),
    name,
    ...WATCH,
  });
  return {
    dir,
    script,
    marker,
    log,
    name,
    procs: [],
    parents: [],
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_MARKER: marker,
      FAKE_PIDFILE: pidfile,
      FAKE_RMCOUNT: rmcount,
      ...extra,
    },
  };
}

/**
 * Run one test in its own box, and remove the dir whether the body passes or
 * fails. The stand-in parent and the run's group go first: the fake podman
 * writes into this dir, and a writer that is still live leaves an entry behind
 * for the removal. A body that failed keeps its own error.
 */
async function withBox(extra: Record<string, string>, body: (b: Box) => Promise<void>): Promise<void> {
  const b = await box(extra);
  let bodyFailed = false;
  try {
    await body(b);
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    for (const parent of b.parents) parent.kill("SIGKILL");
    try {
      for (const proc of b.procs) await endGroup(proc);
    } finally {
      try {
        await removeDir(b.dir);
        liveDirs.delete(b.dir);
      } catch (error) {
        // The body's error says what the test proved wrong; a removal that
        // raced a writer must not replace it.
        if (!bodyFailed) throw error;
      }
    }
  }
}

/**
 * End a run's whole group and wait until no member answers: the wrapper leads
 * its own group, which holds the fake podman client and the watcher. A signal
 * to the wrapper's pid alone leaves the client, and the client writes here.
 */
async function endGroup(proc: ChildProcess): Promise<void> {
  const group = proc.pid === undefined ? undefined : -proc.pid;
  if (group === undefined) return;
  try {
    process.kill(group, "SIGKILL");
  } catch {
    // The group is already gone.
  }
  await waitFor("the run's process group to end", () => {
    try {
      process.kill(group, 0);
      return false;
    } catch {
      return true;
    }
  });
}

/**
 * `rm` unlinks the entries and then calls `rmdir`, so a writer that is still
 * live leaves an entry behind and the error names the dir, not the writer.
 */
async function removeDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    const left = fs.existsSync(dir) ? fs.readdirSync(dir).sort().join(", ") : "(the directory was already gone)";
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`a process was still writing when the gate temp dir was removed: it held ${left}: ${detail}`);
  }
}

// A box made outside `withBox` would keep its dir after the file ends.
after(() => {
  assert.deepEqual([...liveDirs], [], "every gate-run temp dir is removed by the test that made it");
});

/** An exited process that nobody has reaped yet still answers `kill -0`. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!fs.existsSync("/proc/self/stat")) return true;
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

/**
 * The limit stays optional here, unlike in `watchdog.test.ts` and
 * `subagent/index.test.ts`: one bound serves every wait in this file, so a call
 * site that omits the limit still waits no longer than the file means it to.
 *
 * The guard is needed all the same, because `node --test` strips types without
 * checking them: a call site that passes a limit that is not finite must fail
 * here, not wait forever.
 *
 * A new test file copies `watchdog.test.ts`: its limit is required at every
 * call site, so each wait says what it bounds. Keep the default only where one
 * bound serves the whole file, as it does here, and keep the guard either way:
 * every wait helper under `.pi/extensions` fails at once on a limit that is not
 * finite.
 */
async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = TIMEOUT_MS): Promise<void> {
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, `a wait for ${what} needs a finite limit, and got ${timeoutMs}`);
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const readOr = async (file: string, fallback = ""): Promise<string> => {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch {
    return fallback;
  }
};

const calls = async (b: Box): Promise<string[]> => (await readOr(b.log)).trim().split("\n").filter(Boolean);

function wrapper(b: Box, parentPid: number): ChildProcess {
  // The two arguments production passes: the pid, and its start time, which
  // makes a pid the kernel handed to another process read as a dead parent. A
  // `ps` that gives no answer would leave the wrapper comparing two empty
  // tokens, which is the check turned off, so that failure is named here.
  const start = startTimeOf(parentPid, TIMEOUT_MS);
  assert.notEqual(start, "", `ps gave no answer for the start time of pid ${parentPid}`);
  const proc = spawn("/bin/sh", ["-c", b.script, "loxpp-gate", String(parentPid), start], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: b.env,
  });
  b.procs.push(proc);
  return proc;
}

/**
 * A `ps` on the wrapper's `PATH` that answers the parent pid's start time with
 * another process's, and the real `ps` for every other question the watch asks.
 * A pid that the kernel handed to a stranger looks like this to the watch: it
 * answers `kill -0`, and its state is a live process's state, so only the
 * start-time comparison can read the parent as gone.
 *
 * The stranger's answer waits for the gate's container. The watch polls as soon
 * as it starts, so an answer that the first poll takes ends the run before the
 * client has logged its start, and the caller's log assertions then fail at
 * random under load. With the marker, the client is up before the watch can
 * read the parent as gone.
 */
async function otherStartPs(b: Box, parentPid: number): Promise<void> {
  const other = "Mon Jan  1 00:00:00 2001";
  const bin = path.join(b.dir, "psbin");
  await fs.promises.mkdir(bin);
  await fs.promises.writeFile(
    path.join(bin, "ps"),
    [
      "#!/bin/sh",
      'case "$*" in',
      `  *"-o lstart= -p ${parentPid}"*)`,
      `    if command [ -e ${shellQuote(b.marker)} ]; then command printf '%s\\n' ${shellQuote(other)}; exit 0; fi ;;`,
      "esac",
      'exec /bin/ps "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  b.env = { ...b.env, PATH: `${bin}:${b.env.PATH}` };
}

async function finish(proc: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
  proc.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  const code = await new Promise<number | null>((resolve) => proc.once("close", (c) => resolve(c)));
  return { code, stdout, stderr };
}

function standInParent(b: Box): ChildProcess {
  const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  b.parents.push(parent);
  return parent;
}

async function killParent(parent: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
  parent.kill("SIGKILL");
  await exited;
}

const clientPidOf = async (b: Box): Promise<number> => {
  // A file that does not hold a pid fails here and names itself. A wait on a
  // value that is not a pid passes at its first check, so a box whose fake
  // wrote something else would silently check nothing.
  const raw = (await readOr(path.join(b.dir, "client.pid"))).trim();
  const pid = Number.parseInt(raw, 10);
  assert.ok(Number.isInteger(pid) && pid > 1, `the client pid file must hold a pid, and got ${JSON.stringify(raw)}`);
  return pid;
};

test("the gate argv names the container and the wrapper removes it", () => {
  const name = gateContainerName(4242, "c0ffee01");
  assert.equal(name, "loxpp-gate-4242-c0ffee01");
  assert.notEqual(gateContainerName(4242, "c0ffee02"), name, "the unique part keeps two runs apart");

  const argv = gateRunArgv({ image: "loxpp-dev-env", cwd: "/repo", name, script: "make" });
  assert.ok(argv.includes("--rm"));
  assert.ok(argv.includes(`--name=${name}`));
  assert.ok(argv.includes("/repo:/workspace:z"));
  assert.deepEqual(argv.slice(-3), ["bash", "-lc", "make"]);

  const script = buildGateScript({ argv, name });
  for (const needle of [WATCHDOG_MARKER, "parent_pid=${1:-}", "parent_start=${2:-}", 'parent_gone() {', `rm -f --time 0 '${name}'`, "trap 'abort' TERM INT HUP", 'exit "$status"']) {
    assert.ok(script.includes(needle), `the wrapper contains ${needle}`);
  }
});

test("a gate that ends by itself passes its code and its output through", { timeout: 20000 }, async () => {
  await withBox({ FAKE_SELF_EXIT: "0.1" }, async (b) => {
    const done = await finish(wrapper(b, process.pid));
    assert.equal(done.code, 0);
    assert.match(done.stdout, /gate output/);
    const log = await calls(b);
    assert.deepEqual(
      log.map((line) => line.split(" ")[0]),
      ["rm", "run"],
      "the leftover removal runs before the gate, and nothing is removed after it",
    );
  });
});

test("a failing gate keeps its code and its stderr", { timeout: 20000 }, async () => {
  await withBox({ FAKE_SELF_EXIT: "0.1", FAKE_CODE: "3", FAKE_ERR: "test failed" }, async (b) => {
    const done = await finish(wrapper(b, process.pid));
    assert.equal(done.code, 3);
    assert.match(done.stderr, /test failed/);
  });
});

test("the container ends when the parent dies", { timeout: 20000 }, async () => {
  await withBox({}, async (b) => {
    const parent = standInParent(b);
    const proc = wrapper(b, parent.pid!);
    const done = finish(proc);
    try {
      await waitFor("the container to start", () => fs.existsSync(b.marker));
      const clientPid = await clientPidOf(b);
      await killParent(parent);
      await waitFor("the container to be removed", () => !fs.existsSync(b.marker));
      await waitFor("the client to end", () => !alive(clientPid));
      const log = await calls(b);
      // The removal names this run's container, so a wrapper cannot remove
      // another run's container. The second removal is held by the race test
      // below: a container this one already removed ends its client.
      const post = log.slice(log.findIndex((line) => line.startsWith("run")) + 1);
      assert.ok(
        post.some((line) => line.startsWith(`rm -f --time 0 ${b.name}`)),
        `a removal of ${b.name} follows the gate, got: ${post.join(" | ")}`,
      );
    } finally {
      parent.kill("SIGKILL");
      await endGroup(proc);
      await done;
    }
  });
});

test("a client that ignores SIGTERM still loses its container", { timeout: 20000 }, async () => {
  await withBox({ FAKE_IGNORE_TERM: "1" }, async (b) => {
    const parent = standInParent(b);
    const proc = wrapper(b, parent.pid!);
    const done = finish(proc);
    try {
      await waitFor("the container to start", () => fs.existsSync(b.marker));
      const clientPid = await clientPidOf(b);
      await killParent(parent);
      await waitFor("the container to be removed", () => !fs.existsSync(b.marker));
      await waitFor("the client to end", () => !alive(clientPid));
    } finally {
      parent.kill("SIGKILL");
      await endGroup(proc);
      await done;
    }
  });
});

test("an abort ends the run instead of waiting for it", { timeout: 20000 }, async () => {
  await withBox({}, async (b) => {
    const proc = wrapper(b, process.pid);
    const done = finish(proc);
    try {
      await waitFor("the container to start", () => fs.existsSync(b.marker));
      const clientPid = await clientPidOf(b);
      const started = Date.now();
      proc.kill("SIGTERM");
      await waitFor("the wrapper to end", async () => !alive(proc.pid!));
      assert.ok(Date.now() - started < 5000, "the abort did not wait for the container's own end");
      assert.equal(fs.existsSync(b.marker), false, "the container is removed");
      assert.equal(alive(clientPid), false, "the client is gone");
    } finally {
      await endGroup(proc);
      await done;
    }
  });
});

test("a parent pid that another process holds does not keep the gate alive", { timeout: 20000 }, async () => {
  await withBox({}, async (b) => {
    const parent = standInParent(b);
    await otherStartPs(b, parent.pid!);
    const proc = wrapper(b, parent.pid!);
    const done = finish(proc);
    try {
      // The stand-in parent answers `kill -0` and `ps -o stat=` for the whole
      // test, so nothing but the start-time comparison can read it as a dead
      // parent. A wrapper without that comparison polls for as long as it lives.
      await waitFor("the wrapper to end", () => !alive(proc.pid!));
      // The watch's `podman rm` is a child of the watcher, and the wrapper does
      // not wait for it: when the wrapper ends, that removal can still be in
      // flight. The fake writes its log line before it removes the marker, so a
      // marker that is gone carries the removal in the log too.
      await waitFor("the container to be removed", () => !fs.existsSync(b.marker));
      // The gate could not read the parent as gone before the container
      // existed, so a `run` line is what the client wrote while it was up, and
      // it names the container this run removed.
      const log = await calls(b);
      const runAt = log.findIndex((line) => line.startsWith("run"));
      assert.ok(runAt >= 0, `the gate started a container, got: ${log.join(" | ")}`);
      const post = log.slice(runAt + 1);
      assert.ok(
        post.some((line) => line.startsWith(`rm -f --time 0 ${b.name}`)),
        `a removal of ${b.name} follows the gate, got: ${post.join(" | ")}`,
      );
      assert.equal(fs.existsSync(b.marker), false, "the container is removed");
      assert.equal(alive(parent.pid!), true, "the gate ended while the pid it watched still answered");
    } finally {
      parent.kill("SIGKILL");
      await endGroup(proc);
      await done;
    }
  });
});

test("a container created after the first removal is still removed", { timeout: 20000 }, async () => {
  // `podman run` can create the container after the first removal landed. The
  // fake models that by ignoring its first two removals: the one before the
  // run, and the one that should have caught the container.
  await withBox({ FAKE_RM_NOOP_FIRST: "2" }, async (b) => {
    const parent = standInParent(b);
    const proc = wrapper(b, parent.pid!);
    const done = finish(proc);
    try {
      await waitFor("the client to start", () => fs.existsSync(path.join(b.dir, "client.pid")));
      const clientPid = await clientPidOf(b);
      await killParent(parent);
      await waitFor("the container to be removed", () => !fs.existsSync(b.marker));
      await waitFor("the client to end", () => !alive(clientPid));
    } finally {
      parent.kill("SIGKILL");
      await endGroup(proc);
      await done;
    }
  });
});

test("an abort that lands before the container exists still ends it", { timeout: 20000 }, async () => {
  // The first two removals land before the container exists: the one before the
  // run, and the abort's own. A killed client does not remove its container, so
  // the abort's second removal is what ends it.
  await withBox({ FAKE_RM_NOOP_FIRST: "2" }, async (b) => {
    const proc = wrapper(b, process.pid);
    const done = finish(proc);
    try {
      await waitFor("the client to start", () => fs.existsSync(path.join(b.dir, "client.pid")));
      const clientPid = await clientPidOf(b);
      proc.kill("SIGTERM");
      await waitFor("the wrapper to end", async () => !alive(proc.pid!));
      assert.equal(fs.existsSync(b.marker), false, "the container is removed");
      await waitFor("the client to end", () => !alive(clientPid));
    } finally {
      await endGroup(proc);
      await done;
    }
  });
});

test("an abort still ends the run when the removal fails", { timeout: 20000 }, async () => {
  await withBox({ FAKE_IGNORE_TERM: "1", FAKE_RM_FAIL: "1" }, async (b) => {
    const proc = wrapper(b, process.pid);
    const done = finish(proc);
    try {
      await waitFor("the container to start", () => fs.existsSync(b.marker));
      const clientPid = await clientPidOf(b);
      const started = Date.now();
      proc.kill("SIGTERM");
      await waitFor("the wrapper to end", async () => !alive(proc.pid!), TIMEOUT_MS);
      assert.ok(Date.now() - started < 5000, "a failed removal does not hang the tool call");
      await waitFor("the client to end", () => !alive(clientPid));
    } finally {
      await endGroup(proc);
      await done;
    }
  });
});

test("a wait with no finite limit fails at once", { timeout: 5000 }, async () => {
  // Without the guard a NaN limit makes `until` NaN, so the loop never ends and
  // this test times out instead of failing by name.
  await assert.rejects(() => waitFor("a probe that never holds", () => false, Number.NaN), /needs a finite limit, and got NaN/);
  await assert.rejects(() => waitFor("a probe that never holds", () => false, 0), /needs a finite limit, and got 0/);
});

test("a failed gate names its container", () => {
  const note = gateFailureNote("loxpp-gate-7-2");
  assert.match(note, /loxpp-gate-7-2/);
  assert.match(note, /podman rm -f --time 0 loxpp-gate-7-2/);
});

test("a leftover container of the same name is removed before the run", () => {
  const name = gateContainerName(1, "abc12345");
  const script = buildGateScript({ argv: ["podman", "run", `--name=${name}`], name });
  const removeAt = script.indexOf("rm -f");
  assert.ok(removeAt > 0 && removeAt < script.indexOf("'podman' 'run'"), "the removal comes before the run");
  assert.equal(spawnSync("sh", ["-n", "-c", script]).status, 0, "the wrapper is valid shell");
  assert.ok(shellQuote(name).includes(name));
});
