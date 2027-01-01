"""Runs a program a model wrote, next to the reference answer, and says whether the results are equal.

The program runs in its own short-lived Python process: no environment variables, an empty temporary folder, limits on
time, memory and file size, and a hook that refuses files, network and other programs. As root it also becomes the
user "nobody", so it cannot reach a mounted Google Drive.
shortcut: this stops accidents, not an attacker. Run it on a throwaway machine, or add a container before using it at home.
"""

import json
import os
import subprocess
import sys
import tempfile

CHILD = r"""
import sys, json, copy
job = json.load(sys.stdin)
import re, math, heapq, bisect, string, itertools, functools, operator, collections, datetime, calendar, fractions, decimal, typing, statistics, random, dataclasses, unicodedata, _strptime, array, queue, textwrap, numbers, cmath, time, enum
out = sys.stdout
class Quiet:
    def write(self, *a): pass
    def flush(self): pass
sys.stdout = sys.stderr = Quiet()
def hook(event, args):
    if event == "os.listdir" and str(args[0]).startswith(sys.base_prefix): return  # how Python finds a module to import
    if event == "open" and isinstance(args[1], str) and not set(args[1]) & set("wax+") and str(args[0]).startswith(sys.base_prefix): return
    if event == "open" or event.split(".")[0] in ("os", "socket", "subprocess", "shutil", "ctypes", "pty", "signal", "urllib", "http", "ftplib", "tempfile", "glob", "pathlib"):
        raise PermissionError(event)
sys.addaudithook(hook)
res = []
g = {"__name__": "answer"}
try:
    exec(job["src"], g)
    f = g[job["name"]]
    for a in job["inputs"]:
        a = copy.deepcopy(a)
        res.append(["ok", f(*a)])
except BaseException as e:
    res.append(["error", type(e).__name__])
def plain(x):
    if isinstance(x, tuple): return [plain(y) for y in x]
    if isinstance(x, list): return [plain(y) for y in x]
    if isinstance(x, dict): return {"dict": [[repr(k), plain(v)] for k, v in x.items()]}
    if x is None or isinstance(x, (bool, str)): return x
    if isinstance(x, (int, float)): return ["number", float(x)] if abs(x) < 2**53 else ["big", str(x)]
    return ["other", type(x).__name__]
out.write(json.dumps(plain(res)))
out.flush()
"""


def limits():
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (10, 10))
    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1 << 20, 1 << 20))
    if os.getuid() == 0:
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65534)


def run(src, name, inputs):
    """What the function returns for each input, or None if it crashed, hung or is missing."""
    with tempfile.TemporaryDirectory() as d:
        os.chmod(d, 0o755)
        try:
            p = subprocess.run([sys.executable, "-I", "-c", CHILD], input=json.dumps({"src": src, "name": name, "inputs": inputs}),
                               capture_output=True, text=True, timeout=20, cwd=d, env={}, preexec_fn=limits)
            got = json.loads(p.stdout)
        except (subprocess.TimeoutExpired, ValueError):
            return None
    return got if p.returncode == 0 and len(got) == len(inputs) and all(x[0] == "ok" for x in got) else None


_ref = {}


def same(src, ref, name, inputs):
    if name not in _ref:
        _ref[name] = run(ref, name, inputs)
        if _ref[name] is None:
            raise RuntimeError(f"the reference answer for {name} does not run here")
    return run(src, name, inputs) == _ref[name]
