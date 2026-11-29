#!/usr/bin/env python3
"""Run log for the Firmamint dev and reviewer cloud routines (Noor's Live map; LOCL-292, 15 Nov 2026).

Same format as the pm's pm/runlog.py and /Users/dj/develop/orchestrator/state/cloud-agents.json:
  {"agent": "firmamint/dev" | "firmamint/reviewer", "runs": [newest first, at most 30]}
  each run: {"start": ISO, "end": ISO|null, "status": "ok|failed|running|skipped",
             "trigger": "hourly|issue|pr|label|api|manual", "summary": one plain line, "session": "cse_..."|null}

  python3 scripts/runlog.py --agent dev start [--trigger hourly|pr|label|api|manual] [--push]
  python3 scripts/runlog.py --agent dev end ok|failed|skipped "<one-line summary>" [--push]
  python3 scripts/runlog.py --agent dev check

Parallel runs (LOCL-355): two wakes seconds apart (e.g. an APP and an API merge) start two runs at once.
`start --push` and `check` pull the file from origin and look for another `running` run of the same agent
that started up to PARALLEL_MIN minutes BEFORE this one (same second: the smaller session id wins). If there
is one, this run is the later one: it prints "runlog: PARALLEL RUN ..." and exits 3, and the run must end at
once with `end skipped "parallel run: <other> has the queue" --push`. Run `check` again right before claiming
a ticket: it catches the case where the later run pushed its `start` first.
`end` closes this session's own `running` entry (not a parallel run's).

--agent dev      -> dev/state/cloud-runs.json       (agent "firmamint/dev")
--agent reviewer -> reviewer/state/cloud-runs.json  (agent "firmamint/reviewer")
--push commits ONLY that file (explicit path) on branch ops, pull --rebase, push (3 tries).
Without --push the file is left for the run's own commit (commit it by explicit path).
Summaries: no secrets, no private content; e.g. "Firmamint-3: PASS, merged #12 into dev".
"""
import datetime
import json
import os
import re
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENTS = {"dev": "firmamint/dev", "reviewer": "firmamint/reviewer"}
TRIGGERS = ("hourly", "issue", "pr", "label", "api", "manual")
STATUSES = ("ok", "failed", "skipped")
MAX = 30
PARALLEL_MIN = 10  # a running run that started up to this many minutes before us is a parallel twin
EXIT_PARALLEL = 3
SESSION_VARS = ("CLAUDE_CODE_REMOTE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID")
USAGE = __doc__


def now():
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def rel_path(agent):
    return f"{agent}/state/cloud-runs.json"


def load(path, name):
    try:
        with open(path) as f:
            d = json.load(f)
        if isinstance(d, dict) and isinstance(d.get("runs"), list):
            return d
    except (OSError, ValueError):
        pass
    return {"agent": name, "runs": []}


def save(path, d, name):
    d["agent"] = name
    d["runs"] = d["runs"][:MAX]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(d, f, indent=1)
        f.write("\n")


def session_id():
    for v in SESSION_VARS:
        m = re.search(r"(cse_[A-Za-z0-9]+|session_[A-Za-z0-9]+)", os.environ.get(v, ""))
        if m:
            s = m.group(1)
            return "cse_" + s[len("session_"):] if s.startswith("session_") else s
    return None


def clean(summary):
    s = " ".join((summary or "").split())
    s = re.sub(r"xox[a-z]-[0-9A-Za-z-]+|eyJ[0-9A-Za-z._-]{20,}|-----BEGIN[^-]*-----|gh[pousr]_[0-9A-Za-z]{20,}|"
               r"0\.[0-9a-f]{8}-[0-9a-f-]{27,}", "[removed]", s)
    return s[:200]


def git(*a):
    return subprocess.run(["git", "-C", REPO, *a], capture_output=True, text=True)


def parse_time(t):
    try:
        return datetime.datetime.strptime(t or "", "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
    except ValueError:
        return None


def find_own(runs, session, start=None):
    """This run's `running` entry: by session id, else (no id) by its start time, else None."""
    for r in runs:
        if r.get("status") == "running" and session and r.get("session") == session:
            return r
    if start:
        for r in runs:
            if r.get("status") == "running" and r.get("start") == start and not r.get("session"):
                return r
    return None


def find_parallel(runs, own):
    """The earlier `running` twin this run must yield to, or None (LOCL-355)."""
    me = parse_time(own.get("start")) if own else None
    if me is None:
        return None
    for r in runs:
        if r is own or r.get("status") != "running":
            continue
        t = parse_time(r.get("start"))
        if t is None:
            continue
        gap = (me - t).total_seconds()
        if 0 < gap <= PARALLEL_MIN * 60:
            return r
        if gap == 0 and (r.get("session") or "") < (own.get("session") or ""):
            return r
    return None


def resolve_conflict(rel, apply):
    """Mid-rebase conflict on the run log only: redo this run's change on the upstream copy."""
    conflicted = git("diff", "--name-only", "--diff-filter=U").stdout.split()
    if conflicted != [rel]:
        return False
    upstream = git("show", f":2:{rel}")
    try:
        d = json.loads(upstream.stdout)
        if not isinstance(d.get("runs"), list):
            raise ValueError
    except ValueError:
        return False
    apply(d)
    save(os.path.join(REPO, rel), d, d.get("agent") or "")
    git("add", "--", rel)
    return subprocess.run(["git", "-C", REPO, "-c", "core.editor=true", "rebase", "--continue"],
                          capture_output=True, text=True, env={**os.environ, "GIT_EDITOR": "true"}).returncode == 0


def push(rel, name, apply):
    git("add", "--", rel)
    c = git("commit", "-q", "-m", f"{name.split('/')[1]}: run log", "--", rel)
    if c.returncode != 0 and "nothing to commit" not in (c.stdout + c.stderr):
        sys.exit("runlog: commit failed")
    for _ in range(3):
        p = git("pull", "--rebase", "--autostash", "-q", "origin", "ops")
        if p.returncode != 0 and not resolve_conflict(rel, apply):
            git("rebase", "--abort")
            sys.exit("runlog: pull --rebase failed (conflict outside the run log?); rebase aborted")
        if git("push", "-q", "origin", "ops").returncode == 0:
            return
    sys.exit("runlog: push failed 3 times")


def yield_if_parallel(d, own, agent):
    other = find_parallel(d["runs"], own)
    if other is None:
        return
    print(f"runlog: PARALLEL RUN: {other.get('session') or 'another run'} ({other.get('trigger')}) started "
          f"{other.get('start')}, before this run ({own.get('start')}). End this run now:\n"
          f"  python3 scripts/runlog.py --agent {agent} end skipped \"parallel run: "
          f"{other.get('session') or 'another run'} has the queue\" --push")
    sys.exit(EXIT_PARALLEL)


def main(a):
    want_push = "--push" in a
    a = [x for x in a if x != "--push"]
    if "--agent" not in a or a.index("--agent") + 1 >= len(a) or a[a.index("--agent") + 1] not in AGENTS:
        sys.exit(USAGE)
    i = a.index("--agent")
    agent = a[i + 1]
    a = a[:i] + a[i + 2:]
    name, rel = AGENTS[agent], rel_path(agent)
    path = os.path.join(REPO, rel)
    session = session_id()
    if a[:1] == ["check"]:
        git("pull", "--rebase", "--autostash", "-q", "origin", "ops")
        d = load(path, name)
        own = find_own(d["runs"], session)
        if own is None:
            sys.exit("runlog: no running entry of this session (run start first)")
        yield_if_parallel(d, own, agent)
        print(f"runlog: {name} no parallel run")
        return
    if a[:1] == ["start"]:
        trig = a[a.index("--trigger") + 1] if "--trigger" in a and a.index("--trigger") + 1 < len(a) else "hourly"
        if trig not in TRIGGERS:
            sys.exit("runlog: trigger must be " + "|".join(TRIGGERS))
        entry = {"start": now(), "end": None, "status": "running", "trigger": trig,
                 "summary": "running", "session": session}

        def apply(d):
            d["runs"].insert(0, dict(entry))
    elif a[:1] == ["end"] and len(a) >= 3 and a[1] in STATUSES:
        status, summary, ended = a[1], clean(a[2]), now()

        def apply(d):
            run = find_own(d["runs"], session)
            if run is None and not session:  # no session id: fall back to the newest running entry
                run = next((r for r in d["runs"] if r.get("status") == "running"), None)
            if run is None:  # failed before start was written: add a complete entry
                run = {"start": ended, "trigger": "hourly", "session": session}
                d["runs"].insert(0, run)
            run.update({"end": ended, "status": status, "summary": summary})
    else:
        sys.exit(USAGE)
    d = load(path, name)
    apply(d)
    save(path, d, name)
    if want_push:
        push(rel, name, apply)
        d = load(path, name)
    if a[:1] == ["start"]:
        own = find_own(d["runs"], session, entry["start"])
        print(f"runlog: {name} running ({entry['trigger']})")
        if want_push and own is not None:
            yield_if_parallel(d, own, agent)
        return
    print(f"runlog: {name} {status}")


if __name__ == "__main__":
    main(sys.argv[1:])
