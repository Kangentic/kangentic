"""Time a fish shell from its start to a typed line running, with a terminal that
answers fish's startup queries from a chosen moment on, or never.

fish 4.1 and later runs nothing until the terminal answers or 10 s pass, which is why
Kangentic starts it with --features=no-query-term (src/main/pty/spawn/fish-start-args.ts).
Run this again on a new fish, since fish calls that opt-out temporary. It takes about 10 s,
and needs a Linux or macOS machine with fish on PATH, or a container:

  docker run --rm -v "$PWD/scripts:/scripts:ro" python:3.13-alpine sh -c \
    'apk add --no-cache fish >/dev/null; python3 -I /scripts/probe-fish-startup-query.py'

Add `-e PROBE_FISH_ARGS=--features=no-query-term` to `docker run` for the fixed start. `ran` is
the time in seconds. Check the printed version. A fish before 4.1 passes either way, and
alpine:3.22 installs 4.0.2.
"""
import json
import os
import pty
import re
import select
import subprocess
import sys
import tempfile
import time

QUERIES = {
    'DA1': (re.compile(rb'\x1b\[0?c'), b'\x1b[?1;2c'),
    'CPR': (re.compile(rb'\x1b\[6n'), b'\x1b[1;1R'),
}
LIMIT_SECONDS = 25


def run(answer_from, replay_missed):
    """answer_from: seconds after the start the terminal is there, or None for never.
    replay_missed: whether it also answers what was asked before it was there."""
    started = time.time()
    pid, master = pty.fork()
    if pid == 0:
        os.environ['TERM'] = 'xterm-256color'
        os.execvp('fish', ['fish'] + os.environ.get('PROBE_FISH_ARGS', '').split())
    output = b''
    answered = {name: 0 for name in QUERIES}
    asked = {name: 0 for name in QUERIES}
    typed_at = ran_at = None
    present = False
    while time.time() - started < LIMIT_SECONDS:
        ready, _, _ = select.select([master], [], [], 0.02)
        now = time.time() - started
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break  # fish exited: Linux raises above, macOS can return nothing
            output += chunk
        arrives = not present and answer_from is not None and now >= answer_from
        if arrives and answer_from > 0 and not replay_missed:
            # A terminal that was sent only the parsed screen never sees the queries.
            answered = {name: len(pattern.findall(output)) for name, (pattern, _) in QUERIES.items()}
        present = present or arrives
        for name, (pattern, reply) in QUERIES.items():
            asked[name] = len(pattern.findall(output))
            if present:
                for _ in range(asked[name] - answered[name]):
                    os.write(master, reply)
                answered[name] = asked[name]
        if typed_at is None and output:
            os.write(master, b'echo RAN-(math 40 + 2)\r')
            typed_at = now
        if b'RAN-42' in output:
            ran_at = now
            break
    os.close(master)
    try:
        os.kill(pid, 9)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
    return {
        'ran': None if ran_at is None else round(ran_at, 2),
        'asked': asked,
        'warned': b'could not read response' in output,
    }


CASES = {
    'terminal there from the start': (0, True),
    'terminal never there': (None, False),
    'terminal there after 1 s, missed queries answered': (1, True),
    'terminal there after 1 s, missed queries dropped': (1, False),
}

if len(sys.argv) > 1:
    print(sys.argv[1], '=>', json.dumps(run(*CASES[sys.argv[1]])))
else:
    print(subprocess.run(['fish', '--version'], capture_output=True, text=True).stdout.strip(), flush=True)
    # Each case in a home of its own, side by side, since two of them wait 10 s.
    with tempfile.TemporaryDirectory() as root:
        children = []
        for index, name in enumerate(CASES):
            home = os.path.join(root, str(index))
            os.mkdir(home)
            children.append(subprocess.Popen([sys.executable, '-I', __file__, name], env={**os.environ, 'HOME': home}))
        for child in children:
            child.wait()
