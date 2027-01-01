"""Runs the 200 tasks and a speed test on each quant of a model. Made for a free Colab or Kaggle notebook.

  python3 run.py --out FOLDER            every quant of Qwen3.5 9B
  python3 run.py --out FOLDER --report   only print the table from what is saved

Every answer is saved the moment it is marked. Start the same command again after a dropped session and it goes on where
it stopped. Needs only Python's standard library, on Linux.
"""

import argparse
import concurrent.futures
import ctypes
import glob
import hashlib
import json
import math
import os
import shutil
import signal
import subprocess
import tarfile
import threading
import time
import urllib.error
import urllib.request

import tasks

ENGINE = "b13865"  # the llama.cpp build of the speeds on arcflare.net/docs/performance
REPO = "unsloth/Qwen3.5-9B-GGUF"
# Largest first: every other quant is compared against it.
QUANTS = [("Q8_0", "Qwen3.5-9B-Q8_0.gguf"), ("Q6_K", "Qwen3.5-9B-Q6_K.gguf"), ("Q5_K_M", "Qwen3.5-9B-Q5_K_M.gguf"),
          ("Q4_K_M", "Qwen3.5-9B-Q4_K_M.gguf"), ("Q3_K_XL", "Qwen3.5-9B-UD-Q3_K_XL.gguf"),
          ("Q2_K_XL", "Qwen3.5-9B-UD-Q2_K_XL.gguf"), ("IQ2_XXS", "Qwen3.5-9B-UD-IQ2_XXS.gguf")]
SLOTS = 4          # tasks answered at the same time
SLOT_CTX = 10240   # the longest task is about 5,500 tokens, plus 1,500 to answer
LLAMA = "https://github.com/ggml-org/llama.cpp"


def say(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# ------------------------------------------------------- engine, files ----

def fetch(url, dest):
    """Download to dest, going on from a part that is already there. Returns the response headers of the first hop."""
    part = dest + ".part"
    for attempt in range(8):
        have = os.path.getsize(part) if os.path.exists(part) else 0
        req = urllib.request.Request(url, headers={"Range": f"bytes={have}-", "User-Agent": "arcflare-bench"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r, open(part, "ab" if r.status == 206 else "wb") as f:
                shutil.copyfileobj(r, f, 1 << 22)
                left = r.length
            if not left:
                os.replace(part, dest)
                return
        except urllib.error.HTTPError as e:
            if e.code == 416:  # nothing left to ask for
                os.replace(part, dest)
                return
            if e.code == 404:
                raise
            say(f"  download: HTTP {e.code}, trying again")
        except OSError as e:
            say(f"  download: {e}, trying again")
        time.sleep(min(60, 5 * 2 ** attempt))
    raise RuntimeError(f"could not download {url}")


def works(d):
    try:
        return subprocess.run([f"{d}/llama-server", "--version"], env=lib_env(d), capture_output=True, timeout=60).returncode == 0
    except OSError:
        return False


def lib_env(d, gpu=None):
    e = {**os.environ, "LD_LIBRARY_PATH": d + ":" + os.environ.get("LD_LIBRARY_PATH", "")}
    return e if gpu is None else {**e, "CUDA_VISIBLE_DEVICES": str(gpu)}


def engine(work, cuda):
    d = f"{work}/engine-{'cuda' if cuda else 'cpu'}"
    if works(d):
        return d
    names = [f"llama-{ENGINE}-bin-ubuntu-cuda-12.8-x64.tar.gz", f"cudart-llama-{ENGINE}-bin-ubuntu-cuda-12.8-x64.tar.gz"] \
        if cuda else [f"llama-{ENGINE}-bin-ubuntu-x64.tar.gz"]
    os.makedirs(d, exist_ok=True)
    try:
        for n in names:
            say("getting", n)
            fetch(f"{LLAMA}/releases/download/{ENGINE}/{n}", f"{work}/{n}")
            with tarfile.open(f"{work}/{n}") as t:
                for m in t:  # every file goes straight into one folder, whatever path the archive gives it
                    base = os.path.basename(m.name)
                    if m.issym():
                        if not os.path.lexists(f"{d}/{base}"):
                            os.symlink(os.path.basename(m.linkname), f"{d}/{base}")
                    elif m.isfile():
                        with open(f"{d}/{base}", "wb") as f:
                            shutil.copyfileobj(t.extractfile(m), f)
                        os.chmod(f"{d}/{base}", 0o755)
        if works(d):
            return d
        say("the ready-made llama.cpp does not start on this machine")
    except urllib.error.HTTPError as e:
        say(f"no ready-made llama.cpp ({e.code})")
    say("building llama.cpp, which takes 10 to 25 minutes")
    src = f"{work}/llama-src"
    shutil.rmtree(src, ignore_errors=True)
    for c in (["git", "clone", "-q", "--depth", "1", "--branch", ENGINE, LLAMA, src],
              ["cmake", "-S", src, "-B", f"{src}/build", "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF",
               f"-DGGML_CUDA={'ON' if cuda else 'OFF'}", "-DLLAMA_BUILD_TESTS=OFF"],
              ["cmake", "--build", f"{src}/build", "-j", str(os.cpu_count()), "--target", "llama-server", "llama-bench"]):
        p = subprocess.run(c, capture_output=True, text=True)
        if p.returncode:
            raise RuntimeError(f"{c[0]} failed:\n{(p.stdout + p.stderr)[-3000:]}")
    for b in ("llama-server", "llama-bench"):
        shutil.copy(f"{src}/build/bin/{b}", d)
    if not works(d):
        raise RuntimeError("the llama.cpp built here does not start")
    return d


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while b := f.read(1 << 22):
            h.update(b)
    return h.hexdigest()


# ------------------------------------------------------------- results ----

_lock = threading.Lock()


def append(path, row):
    with _lock, open(path, "a") as f:  # opened and closed each time, so Google Drive gets every line
        f.write(json.dumps(row) + "\n")


def load(path):
    rows = []
    if os.path.exists(path):
        with open(path) as f:
            for line in f:
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    pass  # a line cut off when a session dropped: that task runs again
    return rows


def results(out, quant, limit=None):
    """{task id: row} and the newest speed row, for this version of the tasks and this engine."""
    rows = [r for r in load(f"{out}/{quant}.jsonl") if r.get("version") == tasks.VERSION and r.get("engine") == ENGINE]
    return {r["task"]: r for r in rows if "task" in r}, next((r for r in reversed(rows) if "speed" in r), None)


def odds(a, b):
    """Chance of a split at least this uneven if neither file were better (two-sided sign test)."""
    n = a + b
    return min(1.0, 2 * sum(math.comb(n, k) for k in range(min(a, b) + 1)) / 2 ** n) if n else 1.0


def report(out, total=200):
    full, table = {}, []
    for i, (q, _) in enumerate(QUANTS):
        got, sp = results(out, q)
        if i == 0:
            full = got
        if not got and not sp:
            continue
        row = {"quant": q, "done": len(got), "right": sum(r["ok"] for r in got.values()),
               "answered_on": sorted({r.get("gpu") or "processor" for r in got.values()}),
               "cut_off": sum(r["finish"] == "length" for r in got.values()),
               "by_kind": {k: sum(r["ok"] for t, r in got.items() if t.startswith(k)) for k in ("code", "maths", "tools", "long", "exact")}}
        if sp:
            row.update({k: sp[k] for k in ("gpu", "speed", "file_gb", "memory_gb", "sha256")})
        both = [t for t in got if t in full]
        if i and both:
            lost = sum(full[t]["ok"] and not got[t]["ok"] for t in both)
            won = sum(got[t]["ok"] and not full[t]["ok"] for t in both)
            row.update(lost=lost, won=won, chance=round(odds(lost, won), 4))
        table.append(row)
    with open(f"{out}/summary.json", "w") as f:
        json.dump({"repo": REPO, "engine": ENGINE, "tasks_version": tasks.VERSION, "quants": table}, f, indent=1)
    print(f"\n{'quant':9}{'right':>9}{'code':>6}{'maths':>6}{'tools':>6}{'long':>6}{'exact':>6}{'lost':>6}{'won':>5}  "
          f"{'against ' + QUANTS[0][0]:16}{'writes':>8}{'reads':>8}{'memory':>8}")
    for r in table:
        k, s = r["by_kind"], r.get("speed") or {}
        verdict = "-" if "lost" not in r else "not finished" if r["done"] < total or len(full) < total \
            else "no clear change" if r["chance"] >= .05 else "worse" if r["lost"] > r["won"] else "better"
        num = lambda x: f"{x:.1f}" if x else "-"
        print(f"{r['quant']:9}{r['right']:>5}/{r['done']:<3}{k['code']:>6}{k['maths']:>6}{k['tools']:>6}{k['long']:>6}{k['exact']:>6}"
              f"{r.get('lost', '-'):>6}{r.get('won', '-'):>5}  {verdict:16}{num(s.get('write')):>8}{num(s.get('read')):>8}{num(r.get('memory_gb')):>8}")
    gpus = sorted({r["gpu"] for r in table if r.get("gpu")})
    print(f"Speeds are tokens per second on: {', '.join(gpus) or 'not measured yet'}. Memory is in GB.")
    print(f"Tasks were answered on: {', '.join(sorted({m for r in table for m in r['answered_on']})) or 'nothing yet'}.\n", flush=True)
    return table


# ----------------------------------------------------------- measuring ----

def smi(field, gpu):
    return subprocess.run(["nvidia-smi", f"--query-gpu={field}", "--format=csv,noheader,nounits", "-i", str(gpu)],
                          capture_output=True, text=True, check=True).stdout.strip()


def speed(eng, model, gpu):
    """Tokens per second, mean of 5 runs, with the same command as on arcflare.net/docs/performance."""
    p = subprocess.run([f"{eng}/llama-bench", "-m", model, "-ngl", "99", "-p", "2048", "-n", "256", "-r", "5", "-o", "json"],
                       env=lib_env(eng, gpu), capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError("llama-bench failed:\n" + p.stderr[-2000:])
    out = {}
    for r in json.loads(p.stdout):
        k = "write" if r["n_gen"] else "read"
        out[k], out[k + "_sd"] = round(r["avg_ts"], 2), round(r["stddev_ts"], 2)
    return out


def post(port, body, timeout=7200):  # a processor without a graphics card can need 40 minutes for a long answer
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(),
                                 {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def ask(port, t):
    msgs = ([{"role": "system", "content": t["system"]}] if t.get("system") else []) + [{"role": "user", "content": t["prompt"]}]
    body = {"messages": msgs, "temperature": 0, "seed": 1, "max_tokens": t["max_tokens"],
            "chat_template_kwargs": {"enable_thinking": False}}
    if t.get("tools"):
        body["tools"] = t["tools"]
    return post(port, body)


def die_with_parent():
    """A stopped notebook cell must not leave a server behind that holds the graphics card."""
    ctypes.CDLL(None).prctl(1, signal.SIGKILL)


class Server:
    def __init__(self, eng, model, port, gpu, log):
        self.log, self.port = open(log, "w"), port
        self.p = subprocess.Popen(
            [f"{eng}/llama-server", "-m", model, "--host", "127.0.0.1", "--port", str(port), "-ngl", "99" if gpu is not None else "0",
             "-c", str(SLOTS * SLOT_CTX), "-np", str(SLOTS), "--jinja"],
            env=lib_env(eng, gpu), stdout=self.log, stderr=self.log, preexec_fn=die_with_parent)
        for _ in range(600):
            if self.p.poll() is not None:
                break
            try:
                if urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5).status == 200:
                    return
            except OSError:
                time.sleep(1)
        self.stop()
        with open(log) as f:
            raise RuntimeError("llama-server did not start:\n" + f.read()[-3000:])

    def stop(self):
        self.p.terminate()
        try:
            self.p.wait(30)
        except subprocess.TimeoutExpired:
            self.p.kill()
            self.p.wait()
        self.log.close()


def one_quant(a, eng, gpu, quant, file, todo_all, deadline):
    path = f"{a.out}/{quant}.jsonl"
    if os.path.exists(path) and not open(path, "rb").read().endswith(b"\n"):
        with open(path, "a") as f:
            f.write("\n")  # a line cut off by a dropped session must not swallow the next one
    done, sp = results(a.out, quant)
    todo = [t for t in todo_all if t["id"] not in done]
    need_speed = gpu is not None and not sp
    if not todo and not need_speed:
        return say(quant, "is already finished")
    model = a.model or f"{a.work}/{file}"
    if not os.path.exists(model):
        say(quant, "downloading", file)
        fetch(f"https://huggingface.co/{REPO}/resolve/main/{file}", model)
    digest = sp["sha256"] if sp else sha256(model)
    stamp = {"version": tasks.VERSION, "engine": ENGINE, "gpu": smi("name", gpu) if gpu is not None else None}
    before = float(smi("memory.used", gpu)) if gpu is not None else 0
    if need_speed:
        say(quant, "measuring speed")
        rate = speed(eng, model, gpu)
    srv = Server(eng, model, 8100 + (gpu or 0), gpu, f"{a.work}/server-{quant}.log")
    try:
        if need_speed:
            # Loaded with all slots, a little more than one chat with a 32K context needs.
            append(path, {**stamp, "speed": rate, "driver": smi("driver_version", gpu), "sha256": digest,
                          "file_gb": round(os.path.getsize(model) / 1e9, 2),
                          "memory_gb": round((float(smi("memory.used", gpu)) - before) * 1048576 / 1e9, 2), "at": int(time.time())})
            say(quant, f"writes {rate['write']} and reads {rate['read']} tokens per second")
        if todo:
            say(quant, f"{len(todo)} tasks to go")
        count, t0 = [0], time.time()

        def work(t):
            if time.time() > deadline:
                return
            s = time.time()
            res = ask(srv.port, t)
            ch = res["choices"][0]
            ok = bool(t["check"](ch["message"]))
            append(path, {**stamp, "task": t["id"], "ok": ok, "finish": ch["finish_reason"], "sha256": digest,
                          "tokens": res["usage"]["completion_tokens"], "prompt_tokens": res["usage"]["prompt_tokens"],
                          "seconds": round(time.time() - s, 1), "text": ch["message"].get("content"),
                          "calls": tasks.calls_of(ch["message"])})
            count[0] += 1
            if count[0] % 20 == 0:
                say(quant, f"{count[0]} of {len(todo)}, {(time.time() - t0) / 60:.0f} min")

        with concurrent.futures.ThreadPoolExecutor(SLOTS) as ex:
            fs = [ex.submit(work, t) for t in todo]
            for f in concurrent.futures.as_completed(fs):
                if f.exception():  # a broken server, not a wrong answer: stop, so it is not counted
                    for x in fs:
                        x.cancel()
                    raise f.exception()
    finally:
        srv.stop()
    if not a.model and time.time() < deadline:
        os.remove(model)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True, help="where results are kept, for example a Google Drive folder")
    p.add_argument("--work", default="/tmp/arcflare-bench", help="for the engine and the model files")
    p.add_argument("--report", action="store_true")
    p.add_argument("--hours", type=float, default=8.5, help="stop cleanly after this long")
    p.add_argument("--quant", help="only this one")
    p.add_argument("--limit", type=int, help="only this many tasks, spread over all kinds (a trial)")
    p.add_argument("--speed", action="store_true", help="only speed and memory, no tasks")
    p.add_argument("--part", default="1/1", help="only this part of the tasks: 1/2 and 2/2 can run on two machines")
    p.add_argument("--cpu", action="store_true", help="no graphics card: no speed is measured")
    p.add_argument("--engine-dir", help="a folder with llama-server and llama-bench")
    p.add_argument("--model", help="a file that is already here (with --quant)")
    a = p.parse_args()
    os.makedirs(a.out, exist_ok=True)
    os.makedirs(a.work, exist_ok=True)
    if a.report:
        return report(a.out)
    # Kaggle: results of an earlier run, added to the notebook as input, are picked up here.
    for f in glob.glob("/kaggle/input/**/arcflare-bench/*.jsonl", recursive=True):
        if not os.path.exists(f"{a.out}/{os.path.basename(f)}"):
            shutil.copyfile(f, f"{a.out}/{os.path.basename(f)}")
    gpus = [None]
    if not a.cpu:
        if not shutil.which("nvidia-smi"):
            raise SystemExit("No graphics card here. In Colab: Runtime, Change runtime type, T4 GPU. In Kaggle: Settings, Accelerator, GPU T4 x2.")
        gpus = list(range(len(subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True).stdout.strip().splitlines())))
    say("graphics cards:", ", ".join(smi("name", g) for g in gpus) if gpus != [None] else "none, capability only")
    eng = a.engine_dir or engine(a.work, not a.cpu)
    todo = [] if a.speed else tasks.build()
    if a.limit:
        todo = todo[::max(1, len(todo) // a.limit)][:a.limit]
    part, parts = map(int, a.part.split("/"))
    todo = todo[part - 1::parts]
    deadline = time.time() + a.hours * 3600
    queue = [q for q in QUANTS if not a.quant or q[0] == a.quant]
    errors = []

    def worker(gpu):
        while queue and time.time() < deadline and not errors:
            q, f = queue.pop(0)
            try:
                one_quant(a, eng, gpu, q, f, todo, deadline)
                with _lock:
                    report(a.out)
            except Exception as e:
                errors.append(e)

    ts = [threading.Thread(target=worker, args=(g,)) for g in gpus]
    for t in ts:
        t.start()
    try:
        for t in ts:
            t.join()
    except KeyboardInterrupt:
        say("Stopped. What was finished is saved.")
        os._exit(1)
    if errors:
        raise errors[0]
    left = sum(len(results(a.out, q)[0]) < len(todo) for q, _ in QUANTS if not a.quant or q == a.quant)
    say("All done." if not left else f"Time is up with {left} quants to go. Run it again to go on.")


if __name__ == "__main__":
    main()
