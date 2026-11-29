/**
 * The shell text that ends a run when the parent pi process disappears.
 *
 * A `SIGKILL` of pi runs no handler there, so the parent cannot close a run it
 * started: the child keeps its window, or its process group, and its result has
 * nowhere to arrive. The script that starts the child watches the parent
 * instead. It polls the parent's pid and signals the run when the pid is gone.
 *
 * Three call sites share this text: the script kitty runs in a watched window,
 * the wrapper `print.ts` spawns for an unattended run, and the wrapper
 * `gate-run.ts` builds for a gate container. Each script receives the parent
 * pid as its first argument, because kitty starts it from its own environment,
 * and the parent's start time as its second, which `parent-identity.ts` reads
 * while the parent is certainly alive.
 *
 * Pure string helpers only, so the tests load this module directly.
 */

/** Seconds between liveness polls, and between the TERM and the KILL. */
export const WATCH_POLL_S = 1;
export const WATCH_GRACE_S = 2;

/**
 * How long a watched run's end may still complete after the watch sees the
 * parent gone, in seconds.
 *
 * The two events can land in the same instant: the parent's death and the run's
 * own end. The look the watch takes at the child in the iteration that breaks is
 * one process-state read older than that break, so a run that is ending is often
 * still alive there. A run that completes its own end inside the settle ended by
 * itself and keeps its window; a run still alive after it is the stray the watch
 * removes.
 *
 * The width is set by how long a run's own end can take, and not by the width of
 * the race: a child that finishes its work then exits, and a loaded host can
 * stretch that end to about a second. Two seconds is a bound above that case,
 * and it is also the value of `WATCH_GRACE_S`; the two constants stay separate,
 * so that tuning one of them cannot move the other by accident.
 */
export const WATCH_SETTLE_S = 2;

/**
 * A test asserts that each of the three builders writes this marker. A separate
 * test names every module that starts a process, so a new module with its own
 * `spawn` fails until it is listed. The three builders are named by hand: a
 * fourth builder inside a listed module would need that list updated by a
 * reviewer, which no test detects.
 */
export const WATCHDOG_MARKER = "# loxpp subagent watchdog";

/** One POSIX single-quoted word. A literal quote closes, escapes, and reopens. */
export function shellQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

/**
 * Remove a function named `command`, which would shadow the builtin that every
 * other guard depends on. `unset` is a POSIX special builtin, and bash running
 * as `/bin/sh`, or with `--posix`, does not import a function for one (plain
 * `bash` does), so in the shell these scripts start with this line cannot be
 * shadowed itself. dash has no exported functions, so there it is a no-op.
 */
export function clearShadowedCommand(): string[] {
  return ["unset -f command 2>/dev/null"];
}

/**
 * The first argument is the parent pid. Without it nothing can watch. The second
 * is the parent's start time, which tells the parent apart from a later process
 * the kernel handed the same pid. An empty second argument is allowed: it means
 * the caller could not read one, and the state check below is then all the
 * evidence there is.
 */
export function parentPidLines(): string[] {
  return [
    "parent_pid=${1:-}",
    "parent_start=${2:-}",
    'if command [ -z "$parent_pid" ]; then',
    "  command printf '%s\\n' 'loxpp: the run script needs the parent process id' >&2",
    "  exit 1",
    "fi",
  ];
}


/**
 * `kill -0` also succeeds for a zombie that nobody has reaped yet, so a pid's
 * state decides whether it is gone. `ps` answers on every platform kitty runs
 * on; reading `/proc` would leave the zombie to a fallback that keeps the run
 * alive forever.
 *
 * An empty answer means one of two things: the pid is gone, or `ps` cannot
 * answer at all. The two are told apart by asking `ps` to list any pid. Without
 * that check a `ps` that fails makes every run look orphaned, and the watcher
 * then kills a live run and its work. The safe direction is to act only on
 * evidence: when `ps` cannot answer, the run is left alone, which is the
 * behaviour before this watch existed.
 *
 * The probe is not a chosen pid, for two reasons. A script that was signalled
 * alone no longer exists, so asking about the script's own pid makes every pid
 * read as live and the watcher polls forever. And pid 1 is readable only by its
 * owner on a `hidepid` mount, so asking about pid 1 turns the watch off for
 * every other user. A `ps` that lists anything can answer: that is what
 * `PS_PROBE` asks.
 *
 * The watch also assumes that pi and this script share a PID namespace. A `ps`
 * that cannot see pi would report it gone.
 *
 * A state alone answers "some process holds this pid", and the kernel hands a
 * dead process's number to a new one, so the parent's state can be the state of
 * a stranger. `parent_gone`, which the watcher polls, compares the parent's
 * start time against the one the caller recorded, and a different start time is
 * a dead parent. Without a recorded start time it falls back to the state check
 * alone, which is what it watched before the identity was passed in.
 *
 * A shell function inherited from whatever started pi cannot change what the
 * watch does. Every command it runs goes through `command`: a `tr` that prints
 * nothing makes every pid read as gone, a `head` that prints nothing makes `ps`
 * read as unable to answer, a `sleep` that blocks stops the poll, a `printf`
 * that prints nothing loses the exit code, and `[`, `wait`, `cd` and `kill`
 * change the run in their own ways. A function named `command` would shadow the
 * builtin every one of those depends on, so each script clears it first with
 * `clearShadowedCommand`.
 *
 * That line cannot be shadowed where these scripts run: they start as
 * `/bin/sh`, and bash in that mode, or with `--posix`, refuses to import a
 * function for a POSIX special builtin (plain `bash` would import it). The other
 * names the script uses for structure (`:`, `trap`, `set`, `exec`, `exit`,
 * `return`, `shift`, `eval`, `.`, `break`, `continue`, `export`, `readonly`,
 * `times`) are special builtins too, so no function for them can arrive from the
 * parent; and dash rejects most of those names as function names and imports no
 * exported functions at all.
 */
/**
 * The `ps` call that decides whether `ps` can answer at all. It is used only
 * when a pid reads as empty, and a test asserts that every builder carries it.
 */
export const PS_PROBE = "command ps -e -o pid= 2>/dev/null";

export function watchdogFunctions(): string[] {
  return [
    "process_state() {",
    `  command ps -o stat= -p "$1" 2>/dev/null | command tr -d '[:space:]'`,
    "}",
    "",
    // LC_ALL=C and TZ=UTC are set here and in parent-identity.ts, so both sides
    // of the comparison carry the same month and day names in the same zone: the
    // wrapper's environment is not pi's, and a `TZ` that reaches pi need not
    // reach the window's script. The whitespace is removed on both sides because
    // `ps` pads the field.
    "process_start() {",
    `  LC_ALL=C TZ=UTC command ps -o lstart= -p "$1" 2>/dev/null | command tr -d '[:space:]'`,
    "}",
    "",
    "pid_gone() {",
    '  pid_state=$(process_state "$1")',
    '  if command [ -n "$pid_state" ]; then',
    "    case $pid_state in Z*) return 0 ;; esac",
    "    return 1",
    "  fi",
    `  command [ -n "$(${PS_PROBE} | command head -n 1)" ] || return 1`,
    "  return 0",
    "}",
    "",
    "# The parent's own watch: a pid that answers may belong to a different",
    "# process that the kernel handed the number after the parent died, and its",
    "# state is the one `pid_gone` would read as a live parent.",
    "parent_gone() {",
    '  pid_gone "$parent_pid" && return 0',
    '  command [ -n "$parent_start" ] || return 1',
    '  parent_now=$(process_start "$parent_pid")',
    // An empty start time is not evidence of a different process: it means `ps`
    // read the pid's state but not its start time, so the run is left alone.
    '  command [ -n "$parent_now" ] || return 1',
    '  command [ "$parent_now" = "$parent_start" ] || return 0',
    "  return 1",
    "}",
    "",
    "# A group signal must reach the commands the child started, and it must not",
    "# reach a caller that shares this script's group. It is used only when the",
    "# script leads its group, which print.ts arranges by spawning it detached.",
    "leads_group() {",
    `  command [ "$(command ps -o pgid= -p "$$" 2>/dev/null | command tr -d ' ')" = "$$" ]`,
    "}",
  ];
}

/**
 * How far the signals reach.
 *
 * - `children`: the child process only. kitty runs the window's command under
 *   `kitten run-shell`, so the script shares a group with that shell and does
 *   not lead it. The close call below is what ends the window and the rest of
 *   what runs in it.
 * - `group-when-led`: the script's group when the script leads it. print.ts
 *   spawns the wrapper detached, so that is the normal path there, and the
 *   group signal reaches the commands the child started.
 */
export type WatchReach = "children" | "group-when-led";

export interface WatchOptions {
  /** Poll interval, in seconds. */
  pollS?: number;
  /** Time between the TERM and the KILL, in seconds. */
  graceS?: number;
  /**
   * A watched run closes its own window: kitty holds it after the child exits,
   * and the parent that would close it is gone. The window id comes from
   * KITTY_WINDOW_ID, which kitty sets in the window the script runs in.
   *
   * The only option that also asks for `WATCH_SETTLE_S`: a run that ended by
   * itself keeps a window a person may still be reading, so it must not be
   * signalled as an orphan (#1039).
   */
  closeWindow?: { kitten: string; socket: string };
  /**
   * Lines that run after the TERM and before the grace, so a run whose real end
   * is not a signal can be ended there. A gate container is that case: a
   * signalled `podman run` client does not stop its container.
   */
  afterSignal?: string[];
  /**
   * Lines that run after the grace and before the KILL, so a run whose real end
   * races the first action still ends. The gate wrapper removes its container
   * here a second time: `podman run` can create the container after the first
   * removal, and that container would then survive.
   */
  afterGrace?: string[];
  /**
   * Required, with no default: a call site that forgets it would silently stop
   * at the child and leave the commands the child started behind.
   */
  reach: WatchReach;
}

/**
 * The watcher is a background subshell, because the child keeps the script's
 * foreground: `wait` below cannot poll. Its own output goes to /dev/null, so it
 * never holds the window's stdout open after the child is gone.
 */
export function watchdogLines(opts: WatchOptions = {}): string[] {
  const poll = opts.pollS ?? WATCH_POLL_S;
  const grace = opts.graceS ?? WATCH_GRACE_S;
  // An omitted reach falls to the group branch, which `leads_group` guards, so
  // a caller that forgets it cannot lose the commands the child started.
  const signals = (signal: string): string =>
    opts.reach === "children"
      ? `  command kill -${signal} "$child" 2>/dev/null`
      : `  if leads_group; then command kill -${signal} "-$$" 2>/dev/null; else command kill -${signal} "$child" 2>/dev/null; fi`;
  const close = opts.closeWindow
    ? [
        // The window holds the rest of the run: kitty kills what lives in the
        // window it closes. kitty's match flag separates the field from the
        // value with a colon, as `closeWindowArgv` does. The close is unguarded
        // on purpose: the settle below has already told a run that ended by
        // itself from a run this watch ended.
        `  command ${shellQuote(opts.closeWindow.kitten)} @ --to=${shellQuote(opts.closeWindow.socket)} close-window --match=id:"\${KITTY_WINDOW_ID:-}" >/dev/null 2>&1`,
      ]
    : [];
  // A run that was already ending when the parent died keeps its window, so it
  // is not signalled at all. Only a watched run has a window to lose, so only
  // it pays the settle. The look the loop takes at the child, just before it
  // reads the parent, is one process-state read old: a run that is ending is
  // often still alive there. This settle covers the length of such an end, about
  // a second on a loaded host, and the look below then reads it.
  const settle = opts.closeWindow
    ? [
        "  # A run that was already ending when the parent died keeps its window.",
        "  # The loop's look at the child, just before it read the parent, is one",
        "  # process-state read old, so a run that is ending is often still alive",
        "  # there. This settle covers the length of such an end, about a second on",
        "  # a loaded host, and the look below then reads it. A run still alive here",
        "  # is the stray this watch removes.",
        `  command sleep ${WATCH_SETTLE_S}`,
        '  pid_gone "$child" && exit 0',
      ]
    : [];
  return [
    "(",
    `  ${WATCHDOG_MARKER}`,
    "  # The child ending first means the run finished by itself, and a held",
    "  # window then stays. The parent ending first is what this watch is for.",
    "  while :; do",
    '    pid_gone "$child" && exit 0',
    '    parent_gone && break',
    `    command sleep ${poll}`,
    "  done",
    '  pid_gone "$child" && exit 0',
    // The TERM below may reach this subshell when it signals a group, so it
    // must survive that signal to close the window and to send the KILL. It is
    // set before the settle, so the decision the settle makes is the one that
    // stands: the script's own stop signal cannot cut a held window short.
    "  trap '' TERM",
    ...settle,
    signals("TERM"),
    ...(opts.afterSignal ?? []).map((line) => `  ${line}`),
    `  command sleep ${grace}`,
    ...(opts.afterGrace ?? []).map((line) => `  ${line}`),
    signals("KILL"),
    ...close,
    ") >/dev/null 2>&1 &",
    "watcher=$!",
  ];
}

/**
 * The exit paths of a run share one order: the child is signalled, the KILL
 * follows the grace, and the window (if any) is closed last.
 *
 * The stop signal ends a watcher that is still polling. A watcher past its
 * break decides for itself, because it is the one that knows whether the run
 * ended by itself: it settles, looks at the child, and then either leaves the
 * window alone or ends the run and closes it. That decision is why a held
 * window cannot be cut short by this signal after a run's own end (#1039).
 */
export function stopWatcherLines(): string[] {
  return ['command kill "$watcher" 2>/dev/null'];
}
