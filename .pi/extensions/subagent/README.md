# Subagent extension (kitty)

Delegate a task to a separate `pi` process with its own context.

There are two kinds of run, and only one of them has a window.

| Run kind | When | Window | The tool call | The result arrives as |
|---|---|---|---|---|
| **watched** | one task, `interactive` not set to `false` | yes, a new kitty window in pi's tab | returns as soon as the window opens | a `subagent-result` message that wakes the session |
| **unattended** | `interactive: false`, or `tasks`/`chain` | none | waits for the run | the tool result |

A watched run is a normal interactive pi session in its window: chat with it,
watch its work, and redirect it while it runs. The parent never waits for that
person, so it keeps working, or ends its turn, and the end of the run arrives
later as a message.

An unattended run is a child process with pipes. It has no terminal and no
window, it needs no kitty, and it works in any terminal. Parallel and chain
runs are unattended by nature: a chain hands one step's result to the next, and
a batch has no one window to steer.

## Requirements

A watched run needs pi inside a kitty window, and kitty's remote control
**through a socket**. In `~/.config/kitty/kitty.conf`:

```
allow_remote_control socket-only
listen_on unix:/tmp/kitty-{kitty_pid}
```

Restart kitty after the change. A socket address must be in `KITTY_LISTEN_ON`;
`listen_on` is what creates the socket.

Use a literal path. kitty expands `$VAR` in `listen_on`, but it leaves an unset
variable in the path as text, so the copy of kitty's man page that uses
`${TEMP}` makes an invalid line on most Linux systems: `TEMP` is not set there
and the socket never appears. kitty appends `-<pid>` to a `unix:` path that has
no `{kitty_pid}`, so the address it reports is not the text above.

Do not use `allow_remote_control yes` without a `listen_on` line. That setting
opens the terminal channel instead: `kitten @` writes the request to the
controlling terminal and reads kitty's reply from it, and pi reads its keys
from that same terminal. The reply then arrives as input, so a large listing
such as `ls` lands in the prompt. The extension refuses to run a watched job in
that mode and says which two lines to add.

Every call names the socket with `--to`. The code never relies on a fallback.

## Agents

An agent is a markdown file with YAML frontmatter:

```markdown
---
name: scout
description: Fast codebase reconnaissance
tools: read, grep, find, ls, bash
model: anthropic/claude-haiku-4-5
---

You are a scout. Find the code that answers the question, and report file paths
and line numbers. Do not change files.
```

`tools` and `model` are optional. Without `model`, the child inherits the
dispatching session's model and thinking level.

Pi reads agents from:

| Directory | Loaded when |
|---|---|
| `~/.pi/agent/agents/*.md` | always |
| `.pi/agents/*.md` | only with `agentScope: "project"` or `"both"` |

A project agent replaces a user agent of the same name. Project agents are
repository-controlled prompts. The tool asks for confirmation before it runs
one in an untrusted project.

## Use

The model calls the `subagent` tool. A person can ask for it:

```
Use scout to find every place that opens a config file.
Run scout twice in parallel: one for the parser, one for the resolver.
Chain: scout finds the read tool, then worker adds the line range it names.
```

| Mode | Parameters | Notes |
|---|---|---|
| single | `agent`, `task` | one child |
| parallel | `tasks: [{ agent, task }]` | at most 8 tasks, 4 at a time; unattended |
| chain | `chain: [{ agent, task }]` | sequential; a later task may use `{previous}`; unattended |

Other parameters: `agentScope`, `confirmProjectAgents`, `cwd`, `interactive`,
`hold`, `keepFocus`.

- `cwd` sets the child's working directory. The default is the pi session's
  directory.
- `interactive` (default `true` for one task) runs the child as a watched job:
  a person can chat with it, and the call returns as soon as its window opens.
  Set it to `false` for an unattended run: no window, and the call waits.
  `interactive: true` together with `tasks` or `chain` is refused, because a
  batch has no one window to steer.
- `hold: true` keeps a watched window open at a shell after the child exits.
  Use it to read the child's log. The default is to close the window.
- `keepFocus: true` leaves the keyboard in pi's window.

## How a watched run works

1. `kitten @ --to=<socket> launch --match=window_id=<pi window> --type=window
   --cwd=<cwd>` opens the child window as a split in pi's tab. The match on
   pi's own window keeps the placement independent of which kitty window has
   focus. The socket address keeps kitty's reply out of pi's terminal.
2. kitty runs a small shell script. The script enters the working directory and
   starts the child, and it starts a watcher beside the child. The watcher polls
   pi's pid. A `SIGKILL` of pi runs no handler in pi, so the watcher is the only
   thing that ends such a run: it signals the run and closes the window (see
   "When the parent pi dies").
3. The child keeps the terminal: its keys and its TUI stay in the window, and
   only its stderr goes to a log file. It saves a session named
   `subagent: <agent>`. The parent cannot read that terminal, so the child
   loads `mirror.ts`, which appends three record types to the event file:
   `message_end` for each finished message, and `agent_start`/`agent_end`
   around each run.
4. The tool call returns. The parent keeps working, and a footer line names the
   job, its window and its current tool. pi tails the event file, and the
   window's title shows the turn count, the current tool, or `waiting for you`
   when the child is back at its prompt.
5. The child exits, and the exit code goes to a third file. The script stops the
   watcher, so a window that `hold` keeps open stays open. kitty closes the
   window at once, and pi sends `close-window` as a safety net. `hold: true`
   turns both closes off.
6. The parent gets a `subagent-result` message with the child's last assistant
   text and its usage. That message starts a new turn in the parent session, so
   the parent reads the answer and continues. It waits behind a running turn
   rather than cutting into it. The tool call itself only says that the job
   started, and the model is told not to guess the answer before the message
   arrives.

### Closing the window early

A person can end a watched run at any moment:

- Quit the child (`Ctrl+D`, `/quit`) or close the window while it waits at its
  prompt: the run completed, and the answer is its last message.
- Close the window while a turn is still running: kitty kills the child. The
  parent notices within about three and a half seconds (a two-second liveness
  poll plus a one-and-a-half-second grace), keeps what the child had already
  finished, and reports the run as **stopped**, not completed. The message says
  that only finished messages are included, so the parent does not read an older
  answer as the answer to
  its task.
- The last turn itself failed or was interrupted: the run is a failure, even if
  the person closes the window afterwards.

No notification is sent to a session that has ended: a job belongs to the
session that started it, and every shutdown path stops its jobs.

### When the parent pi dies

A `SIGKILL` of pi runs no handler in pi, so no shutdown path runs and the child
would keep its window with nobody to report to. The run script watches pi
instead. It polls pi's pid and reads that process's state, because `kill -0`
also answers for a zombie that nobody has reaped yet. A state alone does not
name the process, though: the kernel hands a dead process's number to a new one,
and the new owner's state would read as a live parent for as long as it lives.
So the parent also passes its own start time, read while it is certainly alive,
and the watcher treats a different start time as a dead parent. When the parent
is gone, the watcher settles, signals the child, waits, kills it, and closes the
window. The close call names the socket, and the script learns its own window id
from `KITTY_WINDOW_ID`.

kitty runs a window's command under `kitten run-shell`, so the script shares
that shell's process group and does not lead it. The watcher therefore signals
the child alone, and the close call ends the rest: kitty ends what lives in the
window it closes, so the commands the child started go too. A held window closes
as well, because the run has no parent to report to and a stray window is what
this watch exists to remove — but only for a run the watch ended. A run's own
end and pi's death can land in the same instant, and the watch can take its last
look at the child before that end completes, so the watch gives the run two
seconds after it sees pi gone and then looks at the child again. A run that
completed its own end inside those two seconds ended by itself, and its window
stays: a held window is the person's to read, and no signal of this watch
touched it. A run still alive after them is the stray this watch removes. It
signals that run, whatever status the run's own signal handler gives, and
closes the window. The two seconds only delay the end of a run that is truly
orphaned. If that close call itself fails, the child is still gone, and the
window stays open with the commands it started, for a person to close.

The watcher kills only on evidence: when `ps` cannot answer for any pid, it
cannot tell a live parent from a dead one, so it leaves the run alone. That is
the behaviour before this watch existed. The same rule covers the start time: a
caller that could not read the parent's start time passes the pid alone, and the
state check is then all the evidence there is. Both sides of the comparison set
`LC_ALL=C` and `TZ=UTC`, because kitty forwards a short list of environment keys
and a `TZ` that reaches pi need not reach the window's script; a token in one
zone and a reading in another would end a live run. The start time has one-second
resolution, so a pid reused inside that same second still reads as the parent;
a pid is reused only after the whole number space turns over (about 45 minutes
on a host that moves 7 640 pids in 5 s), which always lands in a later second.
The check asks `ps` to list any pid,
and not about one chosen pid: a script that was signalled alone no longer
exists, so asking about the script makes every pid read as live and the watcher
polls forever, and pid 1 is readable only by its owner on a `hidepid` mount, so
asking about pid 1 turns the watch off for every other user. The watch also
assumes that pi and the run script see one PID namespace. A `ps` that cannot see
pi reads pi as gone.

The watcher stops at the end of a normal run, so it does not close a window that
`hold` keeps open. A run that ends by itself at the same instant that pi dies
keeps its window too: the watch settles before it signals, so a run whose own
end completes inside those two seconds is seen to have ended and is left alone.
Only a run that is still alive after the settle is the stray the watch removes,
held or not. The width of the settle is set by how long a run's own end takes:
a child that finishes its work then exits, and a loaded host can stretch that
end to about a second. It is `WATCH_SETTLE_S`, two seconds, the same number as
the grace between the signal and the kill.

A shell function inherited from whatever started pi cannot change what the
watch does. Every command it runs goes through `command`: a `tr` that prints
nothing makes every pid read as gone, a `head` that prints nothing makes `ps`
read as unable to answer, a `sleep` that blocks stops the poll, a `printf` that
prints nothing loses the exit code, and `[`, `wait`, `cd` and `kill` change the
run in their own ways. A function named `command` would shadow the builtin every
guard depends on, so each script clears it first with `unset -f command`. That
line cannot be shadowed where these scripts run: they start as `/bin/sh`, and
bash in that mode, or with `--posix`, refuses to import a function for a POSIX
special builtin (plain `bash` would import it). The names the script uses for structure
(`:`, `trap`, `set`, `exec`, `exit`, `return`, `shift`, `eval`, `.`, `break`,
`continue`, `export`, `readonly`, `times`) are special builtins too, so no
function for them can arrive from the parent, and dash rejects most of those
names as function names and imports no exported functions at all.

## How an unattended run works

The child runs `--mode json -p --no-session` as a plain subprocess: stdout
carries the event stream, stderr is kept for the tool result, and the exit code
ends the run. Progress streams into the tool call. There is no window, no kitty
call, and no temporary event file. The child leads its own process group, so an
abort ends it and the commands it started: `SIGTERM` first, then `SIGKILL` after
two seconds. Without the group, a shell that does not forward signals leaves its
own child holding the pipe, and the tool call waits for that child instead of
ending. When pi exits, it kills the group of every run still alive.

The child runs under a short shell script, not directly under pi, for the same
reason as a watched run: a `SIGKILL` of pi runs no handler. The script watches
pi's pid and ends the child and the commands it started when pi is gone. There
is no window to close here, so the script signals the whole process group, and
it does that only when it leads its own group, which `print.ts` arranges by
spawning it detached. A caller that shares a group with the script is never
signalled. The script also reports a command that is not there
(`loxpp subagent: cannot start ...`, exit code 127), which `spawn` used to
report as `ENOENT`.

## Tests

```bash
# Unit tests. A fake `kitten` stands in for kitty, so no terminal is needed.
node --test .pi/extensions/subagent/*.test.ts

# Live tests. These need a running kitty with remote control over a socket: run
# them from a shell inside a kitty window, so KITTY_LISTEN_ON is inherited. The
# split they open lands in that window's tab, not in another tab. The address
# there is the one kitty reports, which may differ from the listen_on text:
# kitty appends -<pid> when the line has no {kitty_pid}.
LOXPP_SUBAGENT_LIVE=1 node --test .pi/extensions/subagent/live.test.ts
```

`LOXPP_SUBAGENT_PI=/path/to/program` makes the extension launch that program
instead of pi. The end-to-end tests use it to run the window plumbing without a
model call.

`index.test.ts` loads the real `index.ts` against a fake `ExtensionAPI`, a fake
kitty and a stand-in child. That needs the pi packages, which `index.ts`
imports: the test skips where they are not installed. `PI_PACKAGES_DIR` points
at a pi installation's `node_modules` when none of the usual places has it.

The two rules that file carries:

- a watched call returns while its child is still running, and the run's end
  arrives as a message that wakes the session;
- an unattended call never calls kitty.
