#!/usr/bin/env python3
"""Checks that an interrupt of tests/mutate.py stops the servers of its suites.

mutate.py runs one suite per mutation, and each suite starts one server per
case. An interrupt kills the process group of each running suite, which takes
the servers of that suite with it. SIGINT reached that cleanup, SIGTERM ended
the script at once, and SIGKILL runs no handler at all (#1238). A server that
stays up keeps its port, so the next run of the suite meets it as a busy port
and the case that uses it fails with no defect behind it.

Each of the three signals runs the real mutate.py, with one mutation of a stub
source and a stub suite that starts one stub server of its own, as
run_stages.py starts its servers. The suite of the SIGINT and SIGTERM cases
starts no watch of its parent, so those two cases hold the cleanup of mutate.py
itself. The suite of the SIGKILL case starts the watch, because a SIGKILL runs
no handler of mutate.py at all.

Two further cases hold the start of a suite:

- a SIGKILL of mutate.py before the suite reaches its watch. The suite then
  reads the pid of the process that reaped it, so only the pid that mutate.py
  names in LOXPP_SUITE_PARENT can end it;
- the real run_stages.py, started by a parent as mutate.py starts it, so a
  change which drops the watch of main() fails here too, and not only a change
  of the watch itself.

A run also owns the directory that holds its mutants (#1337). A signal that
reaches the cleanup of mutate.py leaves no run directory, and one that reaches
no handler leaves one, whatever the number of mutations that were running:
every case names a TMPDIR of its own and counts the directories of the runs in
it. Three cases hold that directory directly:

- a run that reaches its end leaves no directory;
- two mutations at once, ended by a SIGKILL, leave the directory of the run
  and the directory of each of its mutations inside it, and not one directory
  per mutation;
- a run removes the directory of every run that ended, which the kernel tells
  it by releasing the lock that the run held, so a SIGKILL costs one directory
  until the next run and not one per mutation forever.

A signal can also arrive before the run directory exists. A SIGTERM in that
window leaves no directory at all (#1416): mutate.py holds the start open for
MUTATE_START_PAUSE seconds, so this file can end the process inside it.

The base directory of the run names the uid of its user (#1417). The cases
below hold that: a file at the old fixed name does not stop a run, a file at
the name of this user ends the run with one message that names that path, and
so does a base directory that this user cannot use, in each of the shapes that
fails at a different call: a base directory that a run made read-only, one
with no gate file and no write access, and one with no read access. The last
three run only when this file is not root, because root ignores the mode.

Usage:
    tests/check_mutate_interrupt.py

Exit status 0 when every case holds, 1 when a case fails.
"""

import json
import os
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
MUTATE = os.path.join(HERE, "mutate.py")
RUN_STAGES = os.path.join(HERE, "run_stages.py")
# The names of the directories that a run leaves, so a case counts them where
# mutate.py puts them.
sys.path.insert(0, HERE)
import mutate  # noqa: E402
# A suite needs a while to start: a mutation run of a real group starts four.
START_SECONDS = 60
# A cleanup that still waits at this limit did not come back: the suites are
# alive, or one of them ignores the kill. The case then reports, and does not
# end with a traceback from this file.
WAIT_SECONDS = 20
# A killed server ends at once, and the watch of a suite sees its parent go
# within one interval of 0.2 s.
GONE_SECONDS = 15
# The window of the case that kills a parent before its suite starts the watch.
RACE_SECONDS = 1
# How long mutate.py holds its start open for the case that ends it inside that
# window. mutate.py reads MUTATE_START_PAUSE.
START_PAUSE_SECONDS = 3
# How long a cleanup that waits is given to reach its wait, before the case that
# ends it with a second signal sends that signal.
SECOND_SECONDS = 0.5

# One server of its own, in the process group of the suite, as run_stages.py
# starts the servers that it drives. The marker is in the command line of the
# server only, so a case can list the servers of its mutation. A case that holds
# the cleanup of mutate.py starts no watch of the parent here.
STUB_SUITE = '''#!/usr/bin/env python3
import os
import subprocess
import sys
import time

sys.path.insert(0, os.environ["MUTATE_PROBE_TESTS"])
import run_stages

if os.environ.get("MUTATE_PROBE_WATCH"):
    run_stages.watch_parent()
server = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)",
                           os.environ["MUTATE_PROBE_MARKER"]])
with open(os.environ["MUTATE_PROBE_PIDFILE"], "w") as f:
    f.write(str(server.pid))
time.sleep(3600)
'''

# A suite that names the case of its mutation as failed and ends, so the
# mutation is killed and the run reaches its end without a signal.
STUB_KILL = '''#!/usr/bin/env python3
print("FAIL stub: the mutation is killed")
'''

# A suite whose server runs before its watch starts, which is the window that a
# program spends starting. The parent is killed inside that window.
STUB_EARLY = '''#!/usr/bin/env python3
import os
import subprocess
import sys
import time

sys.path.insert(0, os.environ["MUTATE_PROBE_TESTS"])
import run_stages

server = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)",
                           os.environ["MUTATE_PROBE_MARKER"]])
with open(os.environ["MUTATE_PROBE_PIDFILE"], "w") as f:
    f.write(str(server.pid))
with open(os.environ["MUTATE_PROBE_SUITE_PIDFILE"], "w") as f:
    f.write(str(os.getpid()))
with open(os.environ["MUTATE_PROBE_STARTED"], "w") as f:
    f.write("1")
time.sleep(float(os.environ["MUTATE_PROBE_RACE"]))
run_stages.watch_parent()
time.sleep(3600)
'''

# A suite whose server leads a session of its own, so the group kill of an
# interrupt does not reach it. The cleanup of mutate.py then waits for the pipe
# that the server holds, and a second signal can arrive while it waits.
STUB_SESSION_SUITE = '''#!/usr/bin/env python3
import os
import subprocess
import sys
import time

server = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)",
                           os.environ["MUTATE_PROBE_MARKER"]],
                          start_new_session=True)
with open(os.environ["MUTATE_PROBE_PIDFILE"], "w") as f:
    f.write(str(server.pid))
time.sleep(3600)
'''

# Two suites at once, as two mutations of one run start them. Each writes the
# pid of its server to the same file, so a case can see that both run and can
# count the directories of their mutations.
STUB_MANY = '''#!/usr/bin/env python3
import os
import subprocess
import sys
import time

server = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)",
                           os.environ["MUTATE_PROBE_MARKER"]])
with open(os.environ["MUTATE_PROBE_PIDFILE"], "a") as f:
    f.write("%d\\n" % server.pid)
time.sleep(3600)
'''

# A parent of a suite of its own, as mutate.py is: it gives the suite a session
# of its own, names itself as the parent, and then waits. A SIGKILL of it runs
# no handler of it.
STUB_PARENT = '''#!/usr/bin/env python3
import os
import subprocess
import sys
import time

env = dict(os.environ, LOXPP_SUITE_PARENT=str(os.getpid()))
suite = subprocess.Popen([sys.executable, "-u", os.environ["MUTATE_PROBE_SUITE"],
                          os.environ["MUTATE_PROBE_PROG"]],
                         start_new_session=True, env=env)
with open(os.environ["MUTATE_PROBE_PIDFILE"], "w") as f:
    f.write(str(suite.pid))
time.sleep(3600)
'''

# A program that never listens. A suite of the real run_stages.py spends its
# first seconds waiting for it, which is the window that the last case needs.
STUB_PROG = '#!/bin/sh\nsleep 300\n'

FAILED = 0


def check(name, cond, detail=""):
    global FAILED
    if cond:
        print("  ok   %s" % name)
    else:
        FAILED += 1
        print("  FAIL %s  %s" % (name, detail))


def live(pid):
    try:
        with open("/proc/%d/stat" % pid, "rb") as f:
            return f.read().rsplit(b")", 1)[1].split()[0] != b"Z"
    except OSError:
        return False


def pids_naming(text):
    """The live processes whose command line holds text. A process that was
    killed under an init that does not reap stays as a zombie, which runs
    nothing and must not count as a server that is left."""
    found = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open("/proc/%s/cmdline" % name, "rb") as f:
                cmdline = f.read()
        except OSError:
            continue
        if text.encode() in cmdline and live(int(name)):
            found.append(int(name))
    return found


def wait_for(pidfile, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            with open(pidfile) as f:
                text = f.read().strip()
        except OSError:
            text = ""
        if text.isdigit():
            return int(text)
        time.sleep(0.05)
    return None


def wait_gone(names, pid, seconds):
    """Waits until nothing names a text of `names` and the pid has ended.
    Returns the processes that still run when the time is up."""
    deadline = time.time() + seconds
    while True:
        left = {p for text in names if text for p in pids_naming(text)}
        if pid is not None and live(pid):
            left.add(pid)
        if not left or time.time() > deadline:
            return sorted(left)
        time.sleep(0.1)


def kill_all(names, pid):
    """Ends what a case leaves behind, so the next case does not meet it."""
    for target in sorted({p for text in names if text for p in pids_naming(text)}):
        try:
            os.kill(target, signal.SIGKILL)
        except OSError:
            pass
    if pid is not None and live(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass


def write_mutation(d):
    """Writes a stub source, its one mutation, and a stub binary.

    mutate.py refuses a binary that is not an executable file. The stub suites
    never run it: they start the server that a case watches.
    """
    source = os.path.join(d, "source.lox")
    with open(source, "w") as f:
        f.write("OLD\n")
    spec = os.path.join(d, "one.json")
    with open(spec, "w") as f:
        json.dump([{"name": "stub", "old": "OLD", "new": "NEW",
                    "cases": ["stub: the mutation is killed"]}], f)
    loxpp = os.path.join(d, "loxpp")
    with open(loxpp, "w") as f:
        f.write("#!/bin/sh\nexit 0\n")
    os.chmod(loxpp, 0o755)
    return loxpp, source, spec


def write_script(d, name, text):
    path = os.path.join(d, name)
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, 0o755)
    return path


def start_mutate(d, suite, extra, log, spec=None, jobs=None):
    """Starts a real mutate.py whose TMPDIR is a directory of this case, so a
    case counts the `mut-*` directories that the run and its signal leave."""
    loxpp, source, default_spec = write_mutation(d)
    tmp = os.path.join(d, "tmp")
    os.makedirs(tmp, exist_ok=True)
    env = dict(os.environ, MUTATE_PROBE_TESTS=HERE, TMPDIR=tmp, **extra)
    argv = [sys.executable, "-u", MUTATE]
    if jobs is not None:
        argv += ["-j", str(jobs)]
    argv += [loxpp, source, suite, spec or default_spec]
    return subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT, env=env,
                            start_new_session=True)


def run_dirs(d):
    """The directories of the runs that a case's runs left, in the TMPDIR of
    that case."""
    base = os.path.join(d, "tmp", mutate.BASE_NAME)
    try:
        return sorted(n for n in os.listdir(base) if n.startswith(mutate.RUN_PREFIX))
    except OSError:
        return []


def wait_run_dir(d, seconds):
    """Waits until a run of the case holds a run directory, so the case knows
    that the run is inside the window that MUTATE_START_PAUSE holds open."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        if run_dirs(d):
            return True
        time.sleep(0.02)
    return False


def wait_servers(pidfile, count, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            with open(pidfile) as f:
                pids = [int(text) for text in f.read().split()]
        except (OSError, ValueError):
            pids = []
        if len(pids) >= count:
            return pids
        time.sleep(0.05)
    return None


def end_run(proc, names):
    kill_all(names, None)
    if proc.poll() is None:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()


def wait_status(proc):
    """The exit status of a script that a signal should have ended."""
    try:
        return proc.wait(timeout=WAIT_SECONDS)
    except subprocess.TimeoutExpired:
        return None


def mutation_case(sig, watch):
    """One signal, one mutation: mutate.py ends, and its suite's server ends."""
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        marker = "mutate-probe-%d-%d" % (os.getpid(), int(sig))
        pidfile = os.path.join(d, "server.pid")
        suite = write_script(d, "suite.py", STUB_SUITE)
        extra = {"MUTATE_PROBE_MARKER": marker, "MUTATE_PROBE_PIDFILE": pidfile}
        if watch:
            extra["MUTATE_PROBE_WATCH"] = "1"
        # The output goes to a file: a server that survives holds the write end
        # of a pipe, and a read of that pipe would wait for the server that this
        # case holds to be gone.
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, extra, log)
            try:
                server = wait_for(pidfile, START_SECONDS)
                if server is None:
                    return {"server": None, "left": [], "status": None, "dirs": [],
                            "out": open(out).read()}
                proc.send_signal(sig)
                status = wait_status(proc)
                left = wait_gone([marker], server, GONE_SECONDS)
                return {"server": server, "left": left, "status": status,
                        "dirs": run_dirs(d), "out": open(out).read()}
            finally:
                end_run(proc, [marker, suite, d])


def check_mutation_case(sig, name, watch, status=None, dirs=0):
    result = mutation_case(sig, watch)
    if result["server"] is None:
        check("%s: the mutation suite starts its server" % name, False,
              "no server pid within %d s:\n%s" % (START_SECONDS, result["out"][-2000:]))
        return
    out = result["out"]
    check("%s: mutate.py ends" % name, result["status"] is not None,
          "still runs %d s after the signal:\n%s" % (WAIT_SECONDS, out[-2000:]))
    if status is not None:
        check("%s: the exit status is %d" % (name, status), result["status"] == status,
              "got %r" % (result["status"],))
    check("%s: no server is left" % name, not result["left"],
          "pids %s still run:\n%s" % (result["left"], out[-2000:]))
    # A signal that reaches the cleanup of mutate.py removes the directory of
    # its run; one that reaches no handler of it cannot, and the next run does.
    check("%s: %d run %s left" % (name, dirs, "directory is" if dirs == 1 else "directories are"),
          len(result["dirs"]) == dirs, "found %s" % (result["dirs"],))
    check("%s: mutate.py reports no traceback" % name, "Traceback" not in out,
          out[-2000:])


def early_case():
    """mutate.py is killed in the window in which its suite starts, before the
    suite reaches its watch. The suite then reads the pid of the process that
    reaped it, so only the pid that mutate.py names can end it."""
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        marker = "mutate-probe-early-%d" % os.getpid()
        started = os.path.join(d, "started")
        suite_pidfile = os.path.join(d, "suite.pid")
        suite = write_script(d, "suite.py", STUB_EARLY)
        extra = {"MUTATE_PROBE_MARKER": marker,
                 "MUTATE_PROBE_PIDFILE": os.path.join(d, "server.pid"),
                 "MUTATE_PROBE_SUITE_PIDFILE": suite_pidfile,
                 "MUTATE_PROBE_STARTED": started,
                 "MUTATE_PROBE_RACE": str(RACE_SECONDS)}
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, extra, log)
            try:
                wait_for(started, START_SECONDS)
                suite_pid = wait_for(suite_pidfile, START_SECONDS)
                if suite_pid is None:
                    check("SIGKILL in the start of a suite: the suite starts", False,
                          "no suite pid within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                proc.kill()
                wait_status(proc)
                left = wait_gone([marker, d], suite_pid, GONE_SECONDS)
                check("SIGKILL in the start of a suite: the suite ends", not live(suite_pid),
                      "pid %d still runs:\n%s" % (suite_pid, open(out).read()[-2000:]))
                check("SIGKILL in the start of a suite: no server is left", not left,
                      "pids %s still run:\n%s" % (left, open(out).read()[-2000:]))
                dirs = run_dirs(d)
                check("SIGKILL in the start of a suite: 1 run directory is left",
                      len(dirs) == 1, "found %s" % (dirs,))
            finally:
                end_run(proc, [marker, suite, d])


def suite_case():
    """The real suite, started by a parent as mutate.py starts it, and killed as
    soon as the suite exists: the suite must still end, and end its server."""
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        pidfile = os.path.join(d, "suite.pid")
        prog = write_script(d, "prog.sh", STUB_PROG)
        parent = write_script(d, "parent.py", STUB_PARENT)
        out = os.path.join(d, "parent.out")
        env = dict(os.environ, MUTATE_PROBE_SUITE=RUN_STAGES, MUTATE_PROBE_PROG=prog,
                   MUTATE_PROBE_PIDFILE=pidfile)
        with open(out, "w") as log:
            proc = subprocess.Popen([sys.executable, "-u", parent],
                                    stdout=log, stderr=subprocess.STDOUT, env=env)
            try:
                suite = wait_for(pidfile, START_SECONDS)
                if suite is None:
                    check("SIGKILL of a suite's parent: the suite starts", False,
                          "no suite pid within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                proc.kill()
                wait_status(proc)
                left = wait_gone([d], suite, GONE_SECONDS)
                check("SIGKILL of a suite's parent: the suite ends", not live(suite),
                      "pid %d still runs:\n%s" % (suite, open(out).read()[-2000:]))
                check("SIGKILL of a suite's parent: no server is left", not left,
                      "pids %s still run:\n%s" % (left, open(out).read()[-2000:]))
            finally:
                end_run(proc, [d])


def second_signal_case(first, second):
    """A cleanup that waits must end at once on a second signal, of either kind.

    The first signal runs the handler, which gives both signals their default
    action; a second signal must then end the process, and not reach a handler
    that does nothing because a cleanup is already running.
    """
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        name = "second %s" % signal.Signals(second).name
        marker = "mutate-probe-second-%d-%d" % (os.getpid(), int(second))
        pidfile = os.path.join(d, "server.pid")
        suite = write_script(d, "suite.py", STUB_SESSION_SUITE)
        extra = {"MUTATE_PROBE_MARKER": marker, "MUTATE_PROBE_PIDFILE": pidfile}
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, extra, log)
            try:
                server = wait_for(pidfile, START_SECONDS)
                if server is None:
                    check("%s: the mutation suite starts its server" % name, False,
                          "no server pid within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                proc.send_signal(first)
                time.sleep(SECOND_SECONDS)
                check("%s: the cleanup of the first signal waits" % name, proc.poll() is None,
                      "the script ended within %.1f s, so no second signal can arrive"
                      % SECOND_SECONDS)
                proc.send_signal(second)
                try:
                    status = proc.wait(timeout=GONE_SECONDS)
                except subprocess.TimeoutExpired:
                    status = None
                check("%s: the second signal ends the script at once" % name,
                      status == -second, "status %r after %d s:\n%s"
                      % (status, GONE_SECONDS, open(out).read()[-2000:]))
                # mutate.py gave both signals their default action before this
                # one arrived, so no handler of it removed its directory.
                dirs = run_dirs(d)
                check("%s: 1 run directory is left" % name,
                      len(dirs) == 1, "found %s" % (dirs,))
            finally:
                end_run(proc, [marker, suite, d])


def start_window_case(sig):
    """A signal that arrives while mutate.py still makes its run directory leaves
    no directory: the cleanup of main() finds the directory by the pid in its
    name, and needs no local of main() that the signal got to first. Both
    signals of the interrupt reach that cleanup, so both run here."""
    name = "%s in the start of a run" % signal.Signals(sig).name
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_SUITE)
        extra = {"MUTATE_PROBE_MARKER": "unused",
                 "MUTATE_PROBE_PIDFILE": os.path.join(d, "server.pid"),
                 "MUTATE_START_PAUSE": str(START_PAUSE_SECONDS)}
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, extra, log)
            try:
                if not wait_run_dir(d, START_SECONDS + START_PAUSE_SECONDS):
                    check("%s: the run makes its directory" % name, False,
                          "no run directory within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                proc.send_signal(sig)
                status = wait_status(proc)
                text = open(out).read()
                check("%s: mutate.py ends" % name, status is not None,
                      "still runs %d s after the signal:\n%s" % (WAIT_SECONDS, text[-2000:]))
                check("%s: the exit status is %d" % (name, 128 + sig),
                      status == 128 + sig, "got %r" % (status,))
                dirs = run_dirs(d)
                check("%s: 0 run directories are left" % name, not dirs,
                      "found %s" % (dirs,))
                check("%s: mutate.py reports no traceback" % name, "Traceback" not in text,
                      text[-2000:])
            finally:
                end_run(proc, [suite, d])


def base_name_case():
    """The base directory names the uid of its user, so a file at the old fixed
    name does not stop a run (#1417). Before the uid was in the name, that file
    was the base directory of every user."""
    name = "a file at the old base name"
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_KILL)
        tmp = os.path.join(d, "tmp")
        os.makedirs(tmp, exist_ok=True)
        with open(os.path.join(tmp, "loxpp-mutate"), "w") as f:
            f.write("not a directory\n")
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": "unused"}, log)
            try:
                status = wait_status(proc)
                text = open(out).read()
                check("%s: the run reaches its end" % name, status == 0,
                      "status %r:\n%s" % (status, text[-2000:]))
                check("%s: it reports the kill" % name, "killed stub" in text,
                      text[-2000:])
                check("%s: no run directory is left" % name, not run_dirs(d),
                      "found %s" % (run_dirs(d),))
                check("%s: the old name is not touched" % name,
                      os.path.isfile(os.path.join(tmp, "loxpp-mutate")),
                      "the run took the file away")
            finally:
                end_run(proc, [suite, d])


def base_unusable_case():
    """A base directory that is a file ends the run with one message that names
    that path, and no traceback: a run that cannot hold its mutants must say
    which path failed, and the path comes from TMPDIR."""
    name = "a base directory that is a file"
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_KILL)
        base = os.path.join(d, "tmp", mutate.BASE_NAME)
        os.makedirs(os.path.dirname(base), exist_ok=True)
        with open(base, "w") as f:
            f.write("not a directory\n")
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": "unused"}, log)
            try:
                status = wait_status(proc)
                text = open(out).read()
                check("%s: the run exits with 1" % name, status == 1,
                      "status %r:\n%s" % (status, text[-2000:]))
                check("%s: the message names path %s" % (name, base), base in text,
                      text[-2000:])
                check("%s: the base name holds the uid of its user" % name,
                      mutate.BASE_NAME.endswith("-%d" % os.getuid()), base)
                check("%s: the run reports no traceback" % name, "Traceback" not in text,
                      text[-2000:])
            finally:
                end_run(proc, [suite, d])


def base_read_only_case():
    """A base directory that a run made and that then becomes read-only ends the
    next run with one message, and no traceback. The first run leaves its gate
    file there, and the open of that file needs write access to the file only,
    so the second run gets past it and fails later, at the make of its own
    directory. This is the shape that a base directory takes in the field."""
    name = "a base directory that is read-only"
    if os.getuid() == 0:
        print("  skip %s: root ignores the mode" % name)
        return
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_KILL)
        base = os.path.join(d, "tmp", mutate.BASE_NAME)
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            first = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": "unused"}, log)
            try:
                status = wait_status(first)
                check("%s: the first run makes the base directory" % name,
                      status == 0 and os.path.isfile(os.path.join(base, mutate.GATE_NAME)),
                      "status %r, base holds %s"
                      % (status, os.listdir(base) if os.path.isdir(base) else "no directory"))
            finally:
                end_run(first, [suite, d])
            try:
                os.chmod(base, 0o500)
                proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": "unused"}, log)
                try:
                    status = wait_status(proc)
                    text = open(out).read()
                    check("%s: the second run exits with 1" % name, status == 1,
                          "status %r:\n%s" % (status, text[-2000:]))
                    check("%s: the message names path %s" % (name, base), base in text,
                          text[-2000:])
                    check("%s: the run reports no traceback" % name, "Traceback" not in text,
                          text[-2000:])
                finally:
                    end_run(proc, [suite, d])
            finally:
                os.chmod(base, 0o700)


def base_shape_case(name, mode, gate):
    """A base directory that this user cannot use ends the run with one message
    that names the path, and no traceback. `mode` and `gate` pick the call that
    fails first: the open of the gate file when the base directory has no gate
    file, and the sweep when it has no read access."""
    if os.getuid() == 0:
        print("  skip %s: root ignores the mode" % name)
        return
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_KILL)
        base = os.path.join(d, "tmp", mutate.BASE_NAME)
        os.makedirs(base)
        if gate:
            with open(os.path.join(base, mutate.GATE_NAME), "w"):
                pass
        os.chmod(base, mode)
        out = os.path.join(d, "mutate.out")
        try:
            with open(out, "w") as log:
                proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": "unused"}, log)
                try:
                    status = wait_status(proc)
                    text = open(out).read()
                    check("%s: the run exits with 1" % name, status == 1,
                          "status %r:\n%s" % (status, text[-2000:]))
                    check("%s: the message names path %s" % (name, base), base in text,
                          text[-2000:])
                    check("%s: the run reports no traceback" % name, "Traceback" not in text,
                          text[-2000:])
                finally:
                    end_run(proc, [suite, d])
        finally:
            os.chmod(base, 0o700)


def normal_case():
    """A run that reaches its end removes the directory of its run, so it leaves
    no directory, as a run that a signal ended through the cleanup leaves none."""
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_KILL)
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": "unused"}, log)
            try:
                status = wait_status(proc)
                check("a run that reaches its end: it exits with 0", status == 0,
                      "status %r:\n%s" % (status, open(out).read()[-2000:]))
                check("a run that reaches its end: it reports the kill",
                      "killed stub" in open(out).read(), open(out).read()[-2000:])
                dirs = run_dirs(d)
                check("a run that reaches its end: no run directory is left",
                      not dirs, "found %s" % (dirs,))
                base = os.path.join(d, "tmp", mutate.BASE_NAME)
                mode = os.stat(base).st_mode & 0o777
                check("a run that reaches its end: the base directory that it makes is private",
                      mode == 0o700, "mode is %o" % mode)
            finally:
                end_run(proc, [suite, d])


def write_spec(d, names):
    """A mutation file for a run of more than one mutation at a time."""
    spec = os.path.join(d, "many.json")
    with open(spec, "w") as f:
        json.dump([{"name": name, "old": "OLD", "new": name,
                    "cases": ["stub: the mutation is killed"]} for name in names], f)
    return spec


def many_case():
    """Two mutations at once, ended by a SIGKILL: the run leaves one directory,
    which holds the directory of each mutation, and not one per mutation."""
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        marker = "mutate-probe-many-%d" % os.getpid()
        suite = write_script(d, "suite.py", STUB_MANY)
        spec = write_spec(d, ["stub-one", "stub-two"])
        extra = {"MUTATE_PROBE_MARKER": marker,
                 "MUTATE_PROBE_PIDFILE": os.path.join(d, "servers.pid")}
        out = os.path.join(d, "mutate.out")
        with open(out, "w") as log:
            proc = start_mutate(d, suite, extra, log, spec=spec, jobs=2)
            try:
                servers = wait_servers(extra["MUTATE_PROBE_PIDFILE"], 2, START_SECONDS)
                if servers is None:
                    check("SIGKILL of two mutations: both start their server", False,
                          "fewer than 2 server pids within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                proc.kill()
                wait_status(proc)
                wait_gone([marker], None, GONE_SECONDS)
                dirs = run_dirs(d)
                check("SIGKILL of two mutations: 1 run directory is left",
                      len(dirs) == 1, "found %s" % (dirs,))
                if len(dirs) != 1:
                    return
                inside = sorted(os.listdir(os.path.join(d, "tmp", mutate.BASE_NAME, dirs[0])))
                check("SIGKILL of two mutations: the directory holds both mutations",
                      len([n for n in inside if n != mutate.LOCK_NAME]) == 2,
                      "the directory holds %s" % (inside,))
            finally:
                end_run(proc, [marker, suite, d])


def sweep_case():
    """A run removes the directory of every run that ended, so the directory
    that a SIGKILL leaves costs one directory until the next run."""
    with tempfile.TemporaryDirectory(prefix="mutprobe-") as d:
        suite = write_script(d, "suite.py", STUB_SUITE)
        out = os.path.join(d, "mutate.out")
        first = None
        with open(out, "w") as log:
            # A SIGKILL reaches no handler, so the directory of this run stays.
            marker = "mutate-probe-sweep-first-%d" % os.getpid()
            pidfile = os.path.join(d, "first.pid")
            proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": marker,
                                           "MUTATE_PROBE_PIDFILE": pidfile,
                                           "MUTATE_PROBE_WATCH": "1"}, log)
            try:
                if wait_for(pidfile, START_SECONDS) is None:
                    check("SIGKILL of an earlier run: the mutation suite starts its server",
                          False, "no server pid within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                proc.kill()
                wait_status(proc)
                wait_gone([marker], None, GONE_SECONDS)
                dirs = run_dirs(d)
                check("SIGKILL of an earlier run: 1 run directory is left",
                      len(dirs) == 1, "found %s" % (dirs,))
                if len(dirs) != 1:
                    return
                first = dirs[0]
            finally:
                end_run(proc, [marker, suite, d])
            # The next run takes the directory of the run that ended away, and
            # keeps its own until it ends.
            marker = "mutate-probe-sweep-second-%d" % os.getpid()
            pidfile = os.path.join(d, "second.pid")
            proc = start_mutate(d, suite, {"MUTATE_PROBE_MARKER": marker,
                                           "MUTATE_PROBE_PIDFILE": pidfile}, log)
            try:
                if wait_for(pidfile, START_SECONDS) is None:
                    check("a run after a SIGKILL: the mutation suite starts its server",
                          False, "no server pid within %d s:\n%s"
                          % (START_SECONDS, open(out).read()[-2000:]))
                    return
                dirs = run_dirs(d)
                check("a run after a SIGKILL: it removes the directory of the run that ended",
                      first not in dirs, "the directories are %s" % (dirs,))
                check("a run after a SIGKILL: it keeps the directory of its own run",
                      len(dirs) == 1, "found %s" % (dirs,))
                proc.send_signal(signal.SIGTERM)
                wait_status(proc)
                dirs = run_dirs(d)
                check("a run after a SIGKILL: SIGTERM removes its own directory",
                      not dirs, "found %s" % (dirs,))
            finally:
                end_run(proc, [marker, suite, d])


def main():
    print("== mutate.py interrupts")
    # SIGINT is the interrupt that Ctrl-C gives: it holds that this file can see
    # a leak at all. No watch of the parent runs here, so the two cases that the
    # cleanup of mutate.py covers hold that cleanup alone, and both remove the
    # directory of their run.
    check_mutation_case(signal.SIGINT, "SIGINT", watch=False, status=128 + signal.SIGINT)
    # SIGTERM ended the script at once, so the suites kept their servers.
    check_mutation_case(signal.SIGTERM, "SIGTERM", watch=False, status=128 + signal.SIGTERM)
    # SIGKILL runs no handler of mutate.py, so only a watch of the parent in the
    # suite can end its servers, and the directory of the run stays.
    check_mutation_case(signal.SIGKILL, "SIGKILL", watch=True, status=-signal.SIGKILL, dirs=1)
    # The same kill, earlier: before the suite reaches its watch.
    early_case()
    # A cleanup that waits ends at once on a second signal, of either kind.
    second_signal_case(signal.SIGINT, signal.SIGTERM)
    second_signal_case(signal.SIGTERM, signal.SIGINT)
    # One directory per run, and not one per mutation (#1337).
    many_case()
    # A signal in the window of the start leaves no directory either (#1416).
    # Both signals of the interrupt reach the same cleanup, so both run.
    start_window_case(signal.SIGINT)
    start_window_case(signal.SIGTERM)
    # The base directory names the uid of its user (#1417).
    base_name_case()
    base_unusable_case()
    # The field shape: a base directory that a run made, and that then lost its
    # write access, keeps its gate file, so the run fails later, at mkdtemp.
    base_read_only_case()
    # The same rule at the two calls before mkdtemp.
    base_shape_case("a base directory with no gate and no write access", 0o500, gate=False)
    base_shape_case("a base directory with no read access", 0o300, gate=True)
    # A run that reaches its end leaves no directory either.
    normal_case()
    # A run removes the directory of a run that ended.
    sweep_case()
    # The real suite, so that a dropped call of the watch in its main() fails.
    suite_case()
    print("\n%d failed" % FAILED)
    return 0 if FAILED == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
