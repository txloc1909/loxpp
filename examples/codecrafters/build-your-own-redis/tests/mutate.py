#!/usr/bin/env python3
# mutate.py [-j N] <loxpp> <redis.lox> <run_stages.py> <mutations/GROUP.json>
# mutate.py --check <redis.lox> <mutations/GROUP.json>...
#
# Proves that the stage cases can fail. For each mutation (old, new, cases),
# it writes a copy of redis.lox with that replacement (or edits), runs the stage
# suite against the copy, and checks that each named case fails. A suite
# that crashes on the copy also counts as a kill. Prints one
# line per mutation, and exits 1 when a mutation stays alive, when its suite
# prints no check (ERROR), when a suite hits its 420 s limit before every named
# case has failed (TIMEOUT, not a kill), or when its old text is not found exactly once. CI does not run a suite for each mutation: it
# starts one server per mutation and takes minutes. Set REDIS_STAGE_GROUPS (see run_stages.py) to
# run only the group of the named cases.
#
# -j N runs N mutations at once. The default is a quarter of the CPU cores
# (at least 1): some stall probes have limits of 0.1 to 2 s and measure CPU
# time, so a high load can fail a named case with no real defect, and a
# failing named case is a kill.
# The lines print in the order of the mutation file, whatever N is.
#
# --check runs no suite. It applies the edits of each mutation to the text,
# as a run does, and exits 1 when an old text is not found exactly once, a
# mutation names no case, or a mutation changes nothing. CI runs it: a
# change to redis.lox that makes a mutation stale fails in the same pull
# request, not at the next run.
#
# An interrupt cancels the mutations that have not started and kills the
# suites that are running, so the script exits at once. SIGINT and SIGTERM
# both reach that cleanup, with exit status 130 and 143. A SIGKILL reaches no
# handler of this script, so a suite ends its own servers when its parent is
# gone (run_stages.py, watch_parent).
#
# The mutants of one run live in one directory, and the run holds a lock on
# that directory for its whole life. A signal that runs no handler cannot
# remove it, so each run first removes the directories of the runs that have
# ended, which the kernel tells it by releasing those locks.
#
# The base directory that holds those run directories names the uid of its
# maker: on a host with several users, a fixed name is the path of the first
# user who makes it, and every run of another user then shares that path.
import argparse
import concurrent.futures
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

# Every run directory of one user lives in this one directory of the temp
# directory; GATE_NAME orders the removal of the ended runs with the creation
# of a new run, so no run removes a directory that another run is creating.
# The uid keeps a run away from the base directory of another user, which that
# user cannot make. A base directory that is already there is used as it is,
# whatever its owner and its mode.
BASE_NAME = "loxpp-mutate-%d" % os.getuid()
RUN_PREFIX = "mut-run-"
LOCK_NAME = ".lock"
GATE_NAME = "gate"

_lock = threading.Lock()
_live = set()  # suite processes that are running now
_stopping = False
_run_lock = None  # the lock of the run directory, once the run has one


class Stopping(Exception):
    """Raised in a worker that would start a suite after an interrupt."""


def owner_alive(d):
    """True when the run that owns d still holds the lock of d.

    The kernel releases an flock when its holder ends, so a run that a SIGKILL
    ended holds nothing, and its directory is stale at once. A directory that
    another user owns answers EACCES, which counts as alive: this run cannot
    remove it in any case.
    """
    try:
        fd = os.open(os.path.join(d, LOCK_NAME), os.O_RDWR)
    except FileNotFoundError:
        return False  # the run that made d never took its lock
    except OSError:
        # A lock that this run cannot read is not one that it can judge: an
        # ended run leaves a directory for the next run, which is cheap, and a
        # live run that loses its directory is not.
        return True
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False  # the lock was free, so its owner has ended
    except OSError:
        return True
    finally:
        os.close(fd)


def own_prefix():
    """The prefix of every run directory that this process makes. The name of
    such a directory holds its pid, so end_run_dir finds the directory from the
    pid alone, whatever a signal reached."""
    return "%s%d-" % (RUN_PREFIX, os.getpid())


def start_run_dir():
    """Removes the directories of the runs that ended, then makes the directory
    of this run and takes its lock, and returns the path. end_run_dir removes it.

    Every call of the start is inside the handler below: a base directory of
    another owner or mode can let the make and the open of the gate through and
    fail at the sweep, the make of the run directory, or a lock after it."""
    global _run_lock
    base = os.path.join(tempfile.gettempdir(), BASE_NAME)
    try:
        os.makedirs(base, mode=0o700, exist_ok=True)
        gate = os.open(os.path.join(base, GATE_NAME), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            # A run holds the gate until its own lock is held, so a removal of
            # another run cannot take this directory for that of a run that ended.
            fcntl.flock(gate, fcntl.LOCK_EX)
            for name in sorted(os.listdir(base)):
                if name.startswith(RUN_PREFIX):
                    d = os.path.join(base, name)
                    if not owner_alive(d):
                        shutil.rmtree(d, ignore_errors=True)
            path = tempfile.mkdtemp(prefix=own_prefix(), dir=base)
            _run_lock = os.open(os.path.join(path, LOCK_NAME), os.O_RDWR | os.O_CREAT, 0o600)
            fcntl.flock(_run_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(gate)
    except OSError as e:
        # A run that cannot hold its mutants must name the path that failed: the
        # temp directory comes from the environment (TMPDIR), so a traceback
        # leaves the reader to find it.
        sys.exit("mutate.py: cannot use the run directory %s: %s"
                 % (base, e.strerror or e))
    # check_mutate_interrupt.py holds this call open here, in the window in
    # which the run directory exists and start_run_dir has not returned.
    pause = os.environ.get("MUTATE_START_PAUSE")
    if pause:
        time.sleep(float(pause))
    return path


def end_run_dir():
    """Removes every run directory of this process, and then gives up the lock
    of it. A suite that still runs has its mutant open, but this run is ending,
    so its directory goes anyway.

    The pid in the name finds the directory, so this call needs no path: a
    signal can end the process before start_run_dir returns, and the directory
    must go then too."""
    global _run_lock
    base = os.path.join(tempfile.gettempdir(), BASE_NAME)
    try:
        names = os.listdir(base)
    except OSError:
        names = []  # the base directory that start_run_dir could not use
    prefix = own_prefix()
    for name in names:
        if name.startswith(prefix):
            shutil.rmtree(os.path.join(base, name), ignore_errors=True)
    if _run_lock is not None:
        os.close(_run_lock)
        _run_lock = None


def start_suite(argv):
    # Each suite leads its own session, so one kill also ends the servers it started.
    # The lock makes the check and the start atomic with stop_all().
    with _lock:
        if _stopping:
            raise Stopping()
        # The suite must know this pid before it runs a line. A suite that starts
        # after this process was killed reads the pid of the process that reaped
        # it, and a watch of "whatever my parent is" cannot tell that pid from a
        # live one, so the suite would run forever (see run_stages.watch_parent).
        env = dict(os.environ, LOXPP_SUITE_PARENT=str(os.getpid()))
        p = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, start_new_session=True, env=env)
        _live.add(p)
    return p


def end_on_signal(signum, frame):
    """Ends the run through the cleanup in the finally below.

    SIGTERM runs no code of its own, so the suites that are running, and the
    servers of each, would outlive the script. SIGINT takes the same path, so a
    Ctrl-C exits with 130 and prints no traceback. Both signals then take their
    default action, so a second signal of either kind ends the process at once,
    which matters when the cleanup of the first one waits for a suite that
    ignores the kill.
    """
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_DFL)
    raise SystemExit(128 + signum)


def kill_group(p):
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except OSError:
        pass  # the group has already ended


def run_suite(argv):
    """Returns (stdout, timed_out) for one suite run, with a 420 s limit.
    MUTATE_SUITE_TIMEOUT sets the limit in seconds, so a test can reach it."""
    p = start_suite(argv)
    try:
        try:
            return p.communicate(timeout=float(os.environ.get("MUTATE_SUITE_TIMEOUT", 420)))[0], False
        except subprocess.TimeoutExpired:
            kill_group(p)
            return p.communicate()[0], True
    finally:
        with _lock:
            _live.discard(p)


def stop_all():
    global _stopping
    with _lock:
        _stopping = True
        for p in list(_live):
            kill_group(p)


def apply_edits(m, text):
    """Returns (mutant, None), or (None, a SKIP line) when an old text is not found exactly once."""
    # A mutation that needs more than one site gives "edits", a list of
    # [old, new] pairs applied in order; each old text must occur once.
    edits = m.get("edits") or [[m["old"], m["new"]]]
    mutant = text
    for old, new in edits:
        if mutant.count(old) != 1:
            return None, ("SKIP  %-40s old text found %d times: %r"
                          % (m["name"], mutant.count(old), old[:60]))
        mutant = mutant.replace(old, new)
    return mutant, None


def run_mutation(m, text, loxpp, suite, run_dir):
    """Returns (line, bad) for one mutation. bad is True when it is alive or its old text is not unique."""
    cases = m["cases"]
    mutant, skip = apply_edits(m, text)
    if skip is not None:
        return skip, True
    # The directory of the mutation goes on every exit path that runs, and the
    # run directory of a run that no handler of it reached holds what a signal
    # left until the next run removes it.
    with tempfile.TemporaryDirectory(prefix="mut-", dir=run_dir) as d:
        lox = os.path.join(d, "redis.lox")
        with open(lox, "w") as f:
            f.write(mutant)
        wrap = os.path.join(d, "wrap.sh")
        with open(wrap, "w") as f:
            f.write('#!/bin/sh\nexec %s %s "$@"\n' % (loxpp, lox))
        os.chmod(wrap, 0o755)
        out, timed_out = run_suite([sys.executable, "-u", suite, wrap])
    if timed_out:
        out += "\n(timeout)"
    # When none of the named cases printed a result, the copy was not tested
    # (for example, the program never started). That is an error, not a kill
    # and not an alive mutation.
    ran = [c for c in cases if ("FAIL " + c) in out or ("ok   " + c) in out]
    if not ran and not timed_out:
        return ("ERROR %-40s no named case ran" % m["name"], True)
    failed = [c for c in cases if ("FAIL " + c) in out]
    missing = [c for c in cases if c not in failed]
    # A timeout proves nothing about the named cases: a run of all groups,
    # with no REDIS_STAGE_GROUPS, can reach the limit before the group of the
    # mutation ends. It is a bad result, not a kill.
    if missing and timed_out:
        return ("TIMEOUT %-39s the suite hit the limit before these cases failed: %s (not a kill)"
                % (m["name"], missing), True)
    if missing and "group ran to the end" not in out:
        return ("ALIVE %-40s cases that still pass: %s" % (m["name"], missing), True)
    how = "killed" if not missing else "killed (suite crash)"
    return ("%s %-40s" % (how, m["name"]), False)


def check(source, specs):
    """The --check mode: returns the number of bad mutations, and prints one line for each."""
    text = open(source).read()
    bad = 0
    count = 0
    for spec in specs:
        for m in json.load(open(spec)):
            count += 1
            _, skip = apply_edits(m, text)
            if skip is not None:
                print("%s: %s" % (spec, skip))
                bad += 1
            elif not m.get("cases"):
                print("%s: NOCASE %s names no case, so it cannot be killed" % (spec, m["name"]))
                bad += 1
            elif all(old == new for old, new in (m.get("edits") or [[m["old"], m["new"]]])):
                print("%s: NOOP  %s changes nothing, so it cannot be killed" % (spec, m["name"]))
                bad += 1
    print("%d mutations, %d bad" % (count, bad))
    return bad


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--check":
        if len(sys.argv) < 4:
            sys.exit("usage: mutate.py --check <redis.lox> <mutations/GROUP.json>...")
        sys.exit(1 if check(sys.argv[2], sys.argv[3:]) else 0)
    default_jobs = max(1, (os.cpu_count() or 1) // 4)
    ap = argparse.ArgumentParser(
        description="Run each mutation of a group against the stage suite.",
        epilog="mutate.py --check <redis.lox> <mutations/GROUP.json>... "
               "checks the mutation texts and runs no suite.")
    ap.add_argument("-j", dest="jobs", type=int, default=default_jobs, metavar="N",
                    help="mutations to run at once (default: %(default)s, a quarter of the CPU cores, rounded down, at least 1)")
    ap.add_argument("loxpp")
    ap.add_argument("source")
    ap.add_argument("suite")
    ap.add_argument("spec")
    args = ap.parse_args()
    if args.jobs < 1:
        ap.error("-j needs N >= 1")
    # The suites run in other directories, so a relative path would name another file there.
    args.loxpp = os.path.abspath(args.loxpp)
    if not (os.path.isfile(args.loxpp) and os.access(args.loxpp, os.X_OK)):
        ap.error("loxpp is not an executable file: %s" % args.loxpp)

    signal.signal(signal.SIGINT, end_on_signal)
    signal.signal(signal.SIGTERM, end_on_signal)
    text = open(args.source).read()
    mutations = json.load(open(args.spec))
    bad = 0
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs)
    try:
        # The try covers the start too: a signal that meets start_run_dir must
        # reach the cleanup, and the pid in the name of the directory finds it.
        run_dir = start_run_dir()
        futures = [pool.submit(run_mutation, m, text, args.loxpp, args.suite, run_dir)
                   for m in mutations]
        for future in futures:
            line, is_bad = future.result()
            print(line)
            bad += is_bad
    finally:
        # Runs on an interrupt too: cancel the queue, then kill the running suites.
        pool.shutdown(wait=False, cancel_futures=True)
        stop_all()
        pool.shutdown(wait=True)
        end_run_dir()
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
