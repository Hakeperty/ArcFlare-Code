"""The 200 tasks of the ArcFlare quant benchmark, and the checks that mark each answer right or wrong.

The same SEED always gives the same tasks. Change VERSION whenever a task or a check changes: results with different
versions are never compared. Every task carries `gold`, an answer that must pass, which test_bench.py uses.
"""

import datetime
import json
import random
import re

import sandbox
from code_tasks import T as CODE

VERSION = "1"
SEED = 20270101


def task(kind, n, prompt, check, gold, **extra):
    return {"id": f"{kind}-{n:02d}", "kind": kind, "prompt": prompt, "check": check, "gold": gold,
            "max_tokens": 1500, **extra}


def text_of(msg):
    """The answer without any thinking a server left in the text."""
    return re.sub(r"(?s)^.*</think>", "", msg.get("content") or "").strip()


# ---------------------------------------------------------------- code ----

def code_check(name, ref, inputs):
    def check(msg):
        t = text_of(msg)
        blocks = re.findall(r"```(?:python|py)?[ \t]*\n(.*?)```", t, re.S)
        src = max(blocks, key=len) if blocks else t
        return sandbox.same(src, ref, name, inputs)
    return check


def code_tasks():
    for n, (name, spec, ref, inputs) in enumerate(CODE):
        yield task("code", n,
                   f"Write a Python 3 function `{name}`. {spec}\n\nUse only the standard library. "
                   "Reply with one Python code block holding the function and nothing else.",
                   code_check(name, ref, inputs), {"content": f"```python\n{ref}\n```"})


# --------------------------------------------------------------- maths ----

def number_check(want):
    def check(msg):
        m = re.findall(r"answer\s*:\s*[*$ ]*(-?[\d,]+(?:\.\d+)?)", text_of(msg), re.I)
        return bool(m) and float(m[-1].replace(",", "")) == want
    return check


def maths_tasks(r):
    def stock():
        a, b, c, d = r.randint(120, 480), r.randint(11, 39), r.randint(6, 14), r.randint(3, 9)
        back = r.randint(12, 60)
        return (f"A warehouse holds {a} boxes with {b} lamps in each. {c} trucks each take away {d} boxes. Then a shop returns "
                f"{back} loose lamps, and a third of all lamps now in the warehouse, rounded down, are sold. How many lamps are left?",
                (lambda x: x - x // 3)((a - c * d) * b + back))

    def dates():
        d = datetime.date(r.randint(2021, 2028), r.randint(1, 12), r.randint(1, 28))
        k = r.randint(45, 320)
        e = d + datetime.timedelta(k)
        return (f"What is the date {k} days after {d.isoformat()}? Give the day of the year of that date as a number "
                "(1 January is 1).", e.timetuple().tm_yday)

    def order():
        names = r.sample(["Ada", "Bo", "Cai", "Dee", "Eli", "Fay", "Gus"], 6)
        pos = {n: i + 1 for i, n in enumerate(names)}
        clues = [f"{names[2]} finished in place 3.",
                 f"{names[0]} finished two places ahead of {names[2]}.",
                 f"{names[1]} finished right behind {names[0]}.",
                 f"{names[5]} finished behind {names[4]}.",
                 f"{names[3]} finished right ahead of {names[4]}."]
        r.shuffle(clues)
        a, b = r.sample(names, 2)
        return ("Six people ran a race with no ties: " + ", ".join(sorted(names)) + ". " + " ".join(clues) +
                f" Multiply the place of {a} by 10 and add the place of {b}. What do you get?", pos[a] * 10 + pos[b])

    def counting():
        n, a, b, c = r.randint(200, 900), r.choice([3, 4, 6]), r.choice([5, 7]), r.choice([8, 9, 11])
        return (f"How many whole numbers from 1 to {n} are divisible by {a} or by {b}, but not by {c}?",
                sum((i % a == 0 or i % b == 0) and i % c != 0 for i in range(1, n + 1)))

    def steps():
        x, m = r.randint(11, 60), r.randint(13, 41)
        p, q, k = r.randint(3, 9), r.randint(5, 30), r.randint(4, 6)
        y = x
        for _ in range(k):
            y = (y * p + q) % m
        return (f"Start with {x}. Do this {k} times: multiply by {p}, add {q}, then keep only the remainder after division by {m}. "
                "What number do you end with?", y)

    makers = [stock, dates, order, counting, steps]
    for n in range(50):
        q, a = makers[n % 5]()
        yield task("maths", n, q + "\n\nWork it out step by step. End with one line: Answer: <number>",
                   number_check(a), {"content": f"Answer: {a}"})


# ---------------------------------------------------------- tool calls ----

def fn(name, desc, props, required):
    return {"type": "function", "function": {"name": name, "description": desc, "parameters": {
        "type": "object", "properties": props, "required": required}}}


S, I, B = {"type": "string"}, {"type": "integer"}, {"type": "boolean"}
TOOLS = [
    fn("create_event", "Add an event to the calendar.", {
        "title": S, "date": {**S, "description": "YYYY-MM-DD"}, "start": {**S, "description": "HH:MM, 24-hour clock"},
        "minutes": {**I, "description": "Length in minutes"}}, ["title", "date", "start", "minutes"]),
    fn("move_event", "Move an existing event to another time.", {
        "event_id": I, "date": {**S, "description": "YYYY-MM-DD"}, "start": {**S, "description": "HH:MM, 24-hour clock"}},
       ["event_id", "date", "start"]),
    fn("set_timer", "Start a countdown timer.", {"seconds": I, "label": S}, ["seconds"]),
    fn("search_files", "Find files by name or type. Does not read them.", {
        "folder": S, "extension": {**S, "description": "Without the dot, lower case"},
        "newer_than_days": I, "recursive": B}, ["folder", "extension"]),
    fn("read_file", "Read part of a text file.", {
        "path": S, "first_line": {**I, "description": "Counted from 1"}, "last_line": {**I, "description": "Included"}}, ["path"]),
    fn("convert_currency", "Convert money between currencies.", {
        "amount": {"type": "number"}, "from": {**S, "description": "ISO code"}, "to": {**S, "description": "ISO code"}},
       ["amount", "from", "to"]),
    fn("set_light", "Control a lamp.", {
        "room": {**S, "enum": ["kitchen", "bedroom", "hall", "office"]}, "on": B,
        "brightness": {**I, "description": "0 to 100"}}, ["room", "on"]),
]


def calls_of(msg):
    out = []
    for c in msg.get("tool_calls") or []:
        f = c.get("function") or {}
        a = f.get("arguments")
        try:
            a = json.loads(a) if isinstance(a, str) else a
        except ValueError:
            a = None
        out.append([f.get("name"), a])
    return out


def tool_check(want):
    """Exactly these calls, in any order. Text is compared without regard to case; true and 1 are not the same."""
    def norm(c):
        name, a = c
        if isinstance(a, dict):
            a = {k: v.strip().lower() if isinstance(v, str) else float(v) if type(v) in (int, float) else v
                 for k, v in a.items()}
        return json.dumps([name, a], sort_keys=True)

    def check(msg):
        return sorted(map(norm, calls_of(msg))) == sorted(map(norm, want))
    return check


def tool_tasks(r):
    today = datetime.date(2027, 3, 10)  # a Wednesday
    days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    clock = lambda h, m: f"{(h - 1) % 12 + 1}:{m:02d} {'am' if h < 12 else 'pm'}"

    def event():
        k, h, m = r.randint(1, 6), r.randint(7, 20), r.choice([0, 15, 30, 45])
        title, hours = r.choice(["Dentist", "Budget review", "Piano lesson", "Call with Mira"]), r.choice([1.5, 2, 0.75, 2.5])
        d = today + datetime.timedelta(k)
        return (f"Put \"{title}\" in my calendar for this coming {days[d.weekday()]} at {clock(h, m)}. It takes {hours} hours.",
                [["create_event", {"title": title, "date": d.isoformat(), "start": f"{h:02d}:{m:02d}", "minutes": int(hours * 60)}]])

    def move():
        i, k, h = r.randint(1000, 9999), r.randint(8, 40), r.randint(13, 21)
        d = today + datetime.timedelta(k)
        return (f"Event {i} has to move to {k} days from today, {clock(h, 30)}.",
                [["move_event", {"event_id": i, "date": d.isoformat(), "start": f"{h}:30"}]])

    def files():
        f, x, w = r.choice(["/srv/reports", "/home/kim/photos", "/var/log/app"]), r.choice(["PDF", "JPG", "CSV", "LOG"]), r.randint(2, 6)
        rec = r.random() < .5
        return (f"Find the {x} files in {f} from the last {w} weeks. " +
                ("Look in its subfolders too, so set that explicitly." if rec else "Do not look in subfolders, and set that explicitly."),
                [["search_files", {"folder": f, "extension": x.lower(), "newer_than_days": w * 7, "recursive": rec}]])

    def read():
        a, n = r.randint(20, 400), r.randint(10, 60)
        p = r.choice(["/etc/hosts", "src/main.rs", "notes/2026.txt"])
        return (f"Show me {n} lines of {p}, starting at line {a}.",
                [["read_file", {"path": p, "first_line": a, "last_line": a + n - 1}]])

    def two():
        m, s, br = r.randint(2, 20), r.choice([15, 30, 45]), r.randint(1, 9) * 10
        a, b = r.sample(["kitchen", "bedroom", "hall", "office"], 2)
        return (f"Dim the {a} lamp to {br} percent, turn the {b} lamp off, and start a timer for {m} minutes and {s} seconds. "
                "Give no label and no brightness for the lamp that is off.",
                [["set_light", {"room": a, "on": True, "brightness": br}], ["set_light", {"room": b, "on": False}],
                 ["set_timer", {"seconds": m * 60 + s}]])

    def money():
        n, price = r.randint(3, 9), r.randint(12, 95)
        a, b = r.sample([("Swedish kronor", "SEK"), ("euros", "EUR"), ("US dollars", "USD"), ("yen", "JPY")], 2)
        return (f"I am buying {n} tickets at {price} {a[0]} each. What is the total in {b[0]}?",
                [["convert_currency", {"amount": n * price, "from": a[1], "to": b[1]}]])

    def none():
        return (r.choice(["What is the capital of Norway?", "How many minutes are there in three hours?",
                          "Which is larger, 3/4 or 2/3?", "Translate \"good morning\" to Spanish.",
                          "Name one file format for photos."]) + " Just answer.", [])

    makers = [event, move, files, read, two, money, event, two, files, none]
    for n in range(50):
        q, want = makers[n % 10]()
        gold = {"content": "" if want else "Sure.", "tool_calls": [
            {"type": "function", "function": {"name": a, "arguments": json.dumps(b)}} for a, b in want]}
        yield task("tools", n, q, tool_check(want), gold, tools=TOOLS,
                   system="Today is Wednesday 2027-03-10. Use the tools when they are needed, and only then. "
                          "Leave out optional arguments the user did not ask for.")


# ----------------------------------------------------------- long text ----

def last_line_check(want):
    def check(msg):
        m = re.findall(r"answer\s*:\s*(.+)", text_of(msg), re.I)
        return bool(m) and re.sub(r"[*`\"'.]", "", m[-1]).strip().lower() == str(want).lower()
    return check


def long_tasks(r):
    people = ["Alma", "Birk", "Cleo", "Dag", "Edda", "Finn", "Greta", "Hugo", "Iris", "Jon", "Karin", "Leo"]
    rooms = ["Birch", "Cedar", "Maple", "Oak", "Pine", "Rowan", "Spruce", "Willow"]
    things = ["a projector", "two extra chairs", "a whiteboard", "coffee for six", "a spare key", "nothing extra"]
    for n in range(25):
        log = []
        for i in range(150):
            log.append({"no": 4000 + i * 3 + r.randint(0, 2), "who": r.choice(people), "room": r.choice(rooms),
                        "hour": r.randint(7, 18), "want": r.choice(things), "gone": r.random() < .15})
        text = "\n".join(
            f"Entry {e['no']}: {e['who']} booked room {e['room']} for {e['hour']}:00 and asked for {e['want']}."
            + (" This booking was cancelled later the same day." if e["gone"] else "") for e in log)
        k = n % 5
        if k == 0:
            e = r.choice(log[20:130])
            q, a = f"Which room is in entry {e['no']}?", e["room"]
        elif k == 1:
            e = r.choice(log[:60])
            q, a = f"What is the number of the last entry in which {e['who']} booked room {e['room']}?", \
                   [x for x in log if (x["who"], x["room"]) == (e["who"], e["room"])][-1]["no"]
        elif k == 2:
            i = r.randint(20, 120)
            nxt = next(x for x in log[i + 1:] if x["gone"]) if any(x["gone"] for x in log[i + 1:]) else None
            if nxt is None:
                i, nxt = 0, next(x for x in log[1:] if x["gone"])
            q, a = f"Who made the first cancelled booking that comes after entry {log[i]['no']}?", nxt["who"]
        elif k == 3:
            e = r.choice(log)
            q, a = f"How many entries in the whole log are bookings of room {e['room']} by {e['who']}? Count cancelled ones too.", \
                   sum((x["who"], x["room"]) == (e["who"], e["room"]) for x in log)
        else:
            i = r.randint(30, 140)
            q, a = f"Who made the booking in the entry directly before entry {log[i]['no']}?", log[i - 1]["who"]
        yield task("long", n, f"Here is a booking log.\n\n{text}\n\n{q}\n\nEnd with one line: Answer: <answer>",
                   last_line_check(a), {"content": f"Answer: {a}"})


# -------------------------------------------------- exact instructions ----

def exact_check(want):
    return lambda msg: text_of(msg) == want


def json_check(want):
    def check(msg):
        try:
            got = json.loads(text_of(msg))
        except ValueError:
            return False
        # Dumped without sorting, so the order of keys counts, as the task asks.
        return json.dumps(got) == json.dumps(want)
    return check


def exact_tasks(r):
    words = ["river", "stone", "amber", "cloud", "fjord", "lemon", "tiger", "ocean", "maple", "quilt", "piano", "zebra",
             "cabin", "violin", "garden", "window", "basket", "copper", "silver", "meadow"]
    for n in range(25):
        w = r.sample(words, 7)
        k = n % 5
        if k == 0:
            want = " | ".join(x.upper() if i % 2 else x for i, x in enumerate(sorted(w)))
            p = (f"Sort these words alphabetically, write every second word (the 2nd, 4th and so on) in capitals, and join them "
                 f"with \" | \": {', '.join(w)}.")
        elif k == 1:
            want = "\n".join(f"{i}) {x[::-1]}" for i, x in enumerate(w[:5], 1))
            p = (f"Write each of these words backwards, one per line, in the given order, numbered like \"1) \": {', '.join(w[:5])}.")
        elif k == 2:
            ages = [r.randint(18, 80) for _ in range(4)]
            o = sorted(zip(ages, w[:4]))
            want = {"count": 4, "oldest": o[-1][1], "names": [x for _, x in o]}
            ok = len(set(ages)) == 4
            if not ok:
                want["oldest"] = max(zip(ages, w[:4]))[1]
            p = ("Four boats have these ages in years: " + ", ".join(f"{b} {a}" for a, b in zip(ages, w[:4])) +
                 ". Reply with a JSON object with the keys count (a number), oldest (a name) and names (all names from youngest to "
                 "oldest" + ("" if ok else ", equal ages in alphabetical order") + "), in that order. No code block.")
        elif k == 3:
            keep = [x for x in w if len(x) == 5]
            want = ",".join(keep) + f";{len(keep)}"
            p = (f"From this list keep only the words with exactly 5 letters, in the given order, joined with commas and no spaces. "
                 f"Then add a semicolon and how many you kept: {', '.join(w)}.")
        else:
            a, b = r.randint(3, 6), r.choice("aeiou")
            want = " ".join(x.replace(b, "_") for x in w[:a] * 2)
            p = (f"Take the first {a} words of this list, replace every letter \"{b}\" with an underscore, and write the result twice in a "
                 f"row, all on one line with single spaces: {', '.join(w)}.")
        yield task("exact", n, p + " Reply with the result only.", (json_check if k == 2 else exact_check)(want),
                   {"content": json.dumps(want) if k == 2 else want})


def build():
    out = list(code_tasks())
    for i, make in enumerate((maths_tasks, tool_tasks, long_tasks, exact_tasks)):
        out += make(random.Random(SEED + i))
    return out
