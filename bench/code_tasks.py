"""The 50 programming tasks: what the model is asked, a reference answer, and the inputs both are run on.

Each entry is (function name, what it must do, reference source, list of argument tuples).
"""

T = []


def add(name, spec, ref, inputs):
    T.append((name, spec, ref, inputs))


add("merge_shifts", "Takes a list of [start, end] integer pairs. Merge pairs that overlap or are at most 5 apart (next start - current end <= 5). Return the merged pairs as lists, sorted by start.",
    """def merge_shifts(p):
    out = []
    for s, e in sorted(p):
        if out and s - out[-1][1] <= 5: out[-1][1] = max(out[-1][1], e)
        else: out.append([s, e])
    return out""",
    [([[1, 3], [9, 12], [7, 8]],), ([[10, 20], [1, 4], [25, 30], [36, 40]],), ([],), ([[1, 50], [2, 3], [56, 57]],), ([[5, 6], [5, 6]],)])

add("squash", "Run-length encode a string, but only runs of 3 or more: 'aaab' -> '3ab', 'aab' -> 'aab'. Return the string.",
    """def squash(s):
    import itertools
    r = ''
    for c, g in itertools.groupby(s):
        n = len(list(g)); r += f'{n}{c}' if n >= 3 else c * n
    return r""",
    [("aaab",), ("aab",), ("",), ("zzzzzzzzzzzzy",), ("aabbbcccc",), ("  \t\t\t",)])

add("roman_sum", "Takes a list of Roman numerals (strings, 1 to 3999) and returns their sum as a Roman numeral. The sum is at most 3999. An empty list returns ''.",
    """def roman_sum(xs):
    v = dict(I=1, V=5, X=10, L=50, C=100, D=500, M=1000)
    t = 0
    for x in xs:
        for a, b in zip(x, x[1:] + ' '):
            t += -v[a] if b != ' ' and v[b] > v[a] else v[a]
    r = ''
    for n, s in [(1000,'M'),(900,'CM'),(500,'D'),(400,'CD'),(100,'C'),(90,'XC'),(50,'L'),(40,'XL'),(10,'X'),(9,'IX'),(5,'V'),(4,'IV'),(1,'I')]:
        r += s * (t // n); t %= n
    return r""",
    [(["IV", "V"],), (["MCMXCIV", "VI"],), ([],), (["XL", "IX", "I"],), (["CD", "XC", "IX"],)])

add("rotate_ring", "Takes a square matrix (list of lists) and returns a new matrix where only the outermost ring is rotated one step clockwise. Everything inside stays. A 1x1 matrix is unchanged. Do not change the input.",
    """def rotate_ring(m):
    n = len(m); r = [x[:] for x in m]
    if n < 2: return r
    c = [(0, j) for j in range(n)] + [(i, n-1) for i in range(1, n)] + [(n-1, j) for j in range(n-2, -1, -1)] + [(i, 0) for i in range(n-2, 0, -1)]
    for k in range(len(c)):
        a, b = c[k]; x, y = c[k-1]; r[a][b] = m[x][y]
    return r""",
    [([[1, 2], [3, 4]],), ([[1, 2, 3], [4, 5, 6], [7, 8, 9]],), ([[7]],), ([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]],)])

add("bracket_depths", "Takes a string containing ()[]{} and other characters. Return the maximum nesting depth if the brackets are balanced and correctly nested, otherwise -1. Ignore other characters.",
    """def bracket_depths(s):
    st = []; d = 0; p = {')': '(', ']': '[', '}': '{'}
    for c in s:
        if c in '([{': st.append(c); d = max(d, len(st))
        elif c in p:
            if not st or st.pop() != p[c]: return -1
    return -1 if st else d""",
    [("a(b[c]{d(e)})",), ("([)]",), ("",), ("((",), ("}{",), ("x",), ("()[]{[()]}",)])

add("next_palindrome", "Return the smallest palindromic integer strictly greater than the non-negative integer n.",
    """def next_palindrome(n):
    n += 1
    while str(n) != str(n)[::-1]: n += 1
    return n""",
    [(0,), (9,), (99,), (808,), (1991,), (12345,), (99999,)])

add("parse_duration", "Parse strings like '1h30m', '45s', '2d4h' into total seconds. Units are d, h, m, s, each used at most once and in that order. Return None if the string is empty or not valid.",
    """def parse_duration(s):
    import re
    m = re.fullmatch(r'(?:([0-9]+)d)?(?:([0-9]+)h)?(?:([0-9]+)m)?(?:([0-9]+)s)?', s)
    if not s or not m: return None
    return sum(int(x or 0) * k for x, k in zip(m.groups(), (86400, 3600, 60, 1)))""",
    [("1h30m",), ("45s",), ("2d4h",), ("",), ("30m1h",), ("5",), ("1h 2m",), ("1d1h1m1s",), ("3h3h",)])

add("top_words", "Takes a text and an integer k. Words are runs of letters a-z, compared in lower case. Return the k most common words as [word, count] lists, most common first and ties in alphabetical order.",
    """def top_words(t, k):
    import re, collections
    c = collections.Counter(re.findall('[a-z]+', t.lower()))
    return [[w, n] for w, n in sorted(c.items(), key=lambda x: (-x[1], x[0]))[:k]]""",
    [("The cat. the DOG, a cat!", 2), ("b a b a c", 5), ("", 3), ("it's its it", 2), ("x1y x y", 3)])

add("spiral_sum", "Write the numbers 1 to n*n into an n by n grid in a clockwise spiral that starts in the top left corner and goes right first. Return the sum of the main diagonal (top left to bottom right).",
    """def spiral_sum(n):
    g = [[0]*n for _ in range(n)]; i = j = 0; di, dj = 0, 1
    for k in range(1, n*n+1):
        g[i][j] = k
        a, b = i+di, j+dj
        if not (0 <= a < n and 0 <= b < n and g[a][b] == 0): di, dj = dj, -di
        i += di; j += dj
    return sum(g[x][x] for x in range(n))""",
    [(1,), (2,), (3,), (4,), (7,), (10,)])

add("coin_ways", "Takes an amount and a list of distinct positive coin values. Return the number of ways to make the amount where each coin value is used at most 3 times. Order does not matter. Amount 0 has one way.",
    """def coin_ways(a, cs):
    d = [1] + [0]*a
    for c in cs:
        d = [sum(d[i-k*c] for k in range(4) if i-k*c >= 0) for i in range(a+1)]
    return d[a]""",
    [(10, [1, 2, 5]), (0, [3]), (4, [1]), (30, [1, 5, 10, 25]), (100, [5, 10, 20, 50]), (3, [1])])

add("compare_versions", "Compare two version strings such as '1.10.2' and '1.9'. Missing parts count as 0. A version with a '-suffix' (for example '1.0-beta') is lower than the same version without one; two suffixes are compared as plain strings. Return -1, 0 or 1.",
    """def compare_versions(a, b):
    def k(v):
        n, _, s = v.partition('-'); p = [int(x) for x in n.split('.')]
        while p and p[-1] == 0: p.pop()
        return (p, s == '' , s)
    x, y = k(a), k(b)
    return (x > y) - (x < y)""",
    [("1.10.2", "1.9"), ("1.0", "1"), ("1.0-beta", "1.0"), ("2.0-rc1", "2.0-beta"), ("0.9", "0.10"), ("3.0.0-a", "3-a")])

add("longest_run_up", "Return the longest strictly increasing contiguous part of a list of integers, as a list. If several are equally long, return the one with the largest sum; if still equal, the first. An empty list returns [].",
    """def longest_run_up(a):
    runs = []
    for x in a:
        if runs and x > runs[-1][-1]: runs[-1].append(x)
        else: runs.append([x])
    return max(runs, key=lambda r: (len(r), sum(r)), default=[])""",
    [([1, 2, 1, 5, 9],), ([1, 2, 1, 9],), ([],), ([3, 3, 3],), ([5, 4, 3],), ([1, 2, 3, 0, 1, 2, 9],)])

add("caesar_words", "Shift each letter of each word forward in the alphabet by the word's position in the text (the first word by 1, the second by 2, and so on), wrapping after z and keeping upper and lower case. Words are separated by single spaces. Other characters are unchanged.",
    """def caesar_words(s):
    def f(c, k):
        for b in (65, 97):
            if b <= ord(c) < b+26: return chr((ord(c)-b+k) % 26 + b)
        return c
    return ' '.join(''.join(f(c, i) for c in w) for i, w in enumerate(s.split(' '), 1))""",
    [("abc abc",), ("Zz, top!",), ("",), (" ".join(["az"] * 28),), ("A1 b2",)])

add("island_sizes", "Takes a list of equal-length strings where '#' is land and '.' is water. Cells touch up, down, left and right only. Return the sizes of all islands, largest first.",
    """def island_sizes(g):
    L = {(i, j) for i, r in enumerate(g) for j, c in enumerate(r) if c == '#'}; out = []
    while L:
        st = [L.pop()]; n = 0
        while st:
            i, j = st.pop(); n += 1
            for q in ((i+1, j), (i-1, j), (i, j+1), (i, j-1)):
                if q in L: L.remove(q); st.append(q)
        out.append(n)
    return sorted(out, reverse=True)""",
    [(["##.", "..#", "#.#"],), ([],), (["..."],), (["#.#", ".#.", "#.#"],), (["####", "#..#", "####"],)])

add("split_bill", "Takes a total in cents and a number of people. Split it so that shares differ by at most 1 cent, larger shares first. Return the list of shares. If people is 0 or less, return [].",
    """def split_bill(t, p):
    if p <= 0: return []
    q, r = divmod(t, p)
    return [q+1]*r + [q]*(p-r)""",
    [(100, 3), (0, 2), (5, 0), (7, 7), (2, 5), (1001, 4)])

add("camel_to_snake", "Convert camelCase or PascalCase to snake_case. A run of capitals is one word, except that its last capital starts the next word when a lower case letter follows: 'parseHTTPResponse' -> 'parse_http_response'. Digits stay attached to the word before them.",
    """def camel_to_snake(s):
    import re
    s = re.sub(r'([A-Z]+)([A-Z][a-z])', r'\\1_\\2', s)
    return re.sub(r'([a-z0-9])([A-Z])', r'\\1_\\2', s).lower()""",
    [("parseHTTPResponse",), ("userID",), ("X",), ("",), ("getUser2Name",), ("HTMLParser",), ("already",)])

add("josephus_order", "People numbered 1 to n stand in a circle. Starting the count at person 1, every k-th person is removed, and counting continues from the next person. Return the list of numbers in the order they are removed.",
    """def josephus_order(n, k):
    p = list(range(1, n+1)); i = 0; o = []
    while p:
        i = (i+k-1) % len(p); o.append(p.pop(i))
    return o""",
    [(7, 3), (1, 5), (0, 2), (5, 1), (6, 10)])

add("flatten_keys", "Flatten a nested dict to a dict whose keys are the path joined with '.'. Lists are flattened too, with the index as the key. Empty dicts and empty lists are kept as values. Example: {'a': {'b': [1, {}]}} -> {'a.b.0': 1, 'a.b.1': {}}.",
    """def flatten_keys(d):
    o = {}
    def w(v, p):
        if isinstance(v, (dict, list)) and v:
            for k, x in (v.items() if isinstance(v, dict) else enumerate(v)): w(x, p + [str(k)])
        else: o['.'.join(p)] = v
    for k, v in d.items(): w(v, [str(k)])
    return o""",
    [({"a": {"b": [1, {}]}},), ({},), ({"x": [], "y": None},), ({"a": [[1, 2], [3]]},), ({"k": {"l": {"m": "s"}}, "n": 0},)])

add("median_window", "Takes a list of integers and an odd window size w. Return the medians of every full window of w neighbouring values, in order. If the list is shorter than w, return [].",
    """def median_window(a, w):
    return [sorted(a[i:i+w])[w//2] for i in range(len(a)-w+1)]""",
    [([1, 9, 2, 8, 3], 3), ([1, 2], 3), ([4, 3], 1), ([5, 5, 1, 1, 9, 9, 0], 5), ([], 1)])

add("balance_times", "Takes a list of clock times 'HH:MM' in any order. Return the smallest gap in minutes between any two of them on a 24-hour clock that wraps at midnight. With fewer than two times return -1.",
    """def balance_times(ts):
    m = sorted(int(t[:2])*60+int(t[3:]) for t in ts)
    if len(m) < 2: return -1
    return min([b-a for a, b in zip(m, m[1:])] + [m[0]+1440-m[-1]])""",
    [(["23:50", "00:05", "12:00"],), (["10:00"],), (["08:00", "08:00"],), (["00:00", "12:00"],), (["06:30", "05:10", "22:22"],)])

add("digit_persistence", "Multiply the digits of a positive integer, ignoring zeros, and repeat on the result until one digit is left. Return [number of rounds, final digit].",
    """def digit_persistence(n):
    r = 0
    while n > 9:
        p = 1
        for c in str(n):
            if c != '0': p *= int(c)
        n = p; r += 1
    return [r, n]""",
    [(7,), (10,), (39,), (999,), (1000,), (2777788888,), (505,)])

add("topo_order", "Takes an integer n and a list of [a, b] pairs meaning that task a must come before task b. Tasks are 0 to n-1. Return the order that is smallest in dictionary order, or [] if there is a cycle.",
    """def topo_order(n, es):
    import heapq
    d = [0]*n; g = [[] for _ in range(n)]
    for a, b in es: g[a].append(b); d[b] += 1
    h = [i for i in range(n) if d[i] == 0]; o = []
    while h:
        x = heapq.heappop(h); o.append(x)
        for y in g[x]:
            d[y] -= 1
            if d[y] == 0: heapq.heappush(h, y)
    return o if len(o) == n else []""",
    [(4, [[3, 0], [0, 1]]), (2, [[0, 1], [1, 0]]), (3, []), (5, [[4, 0], [4, 1], [1, 0], [2, 3]]), (1, [[0, 0]])])

add("wrap_text", "Wrap a text to lines of at most w characters, breaking at spaces only. Words are separated by any amount of whitespace and joined by one space. A word longer than w gets its own line. Return the list of lines.",
    """def wrap_text(t, w):
    o = []
    for x in t.split():
        if o and len(o[-1]) + 1 + len(x) <= w: o[-1] += ' ' + x
        else: o.append(x)
    return o""",
    [("the quick  brown fox", 9), ("", 5), ("abcdefgh ij k", 4), ("a b c d", 3), ("one\ntwo three", 7)])

add("bin_gap_sum", "Return the sum of the lengths of all runs of zeros that have a 1 on both sides in the binary form of a positive integer. Example: 1001000 in binary gives 2.",
    """def bin_gap_sum(n):
    return bin(n)[2:].strip('0').count('0')""",
    [(72,), (1,), (8,), (1041,), (21,), (255,), (1 << 40 | 1,)])

add("knight_moves", "On an 8x8 chess board, return the fewest knight moves from square a to square b, both given like 'e4'.",
    """def knight_moves(a, b):
    p = lambda s: (ord(s[0])-97, int(s[1])-1)
    s, t = p(a), p(b); seen = {s}; f = [s]; n = 0
    while t not in seen:
        f = [(x+i, y+j) for x, y in f for i in (-2,-1,1,2) for j in (-2,-1,1,2) if abs(i) != abs(j) and 0 <= x+i < 8 and 0 <= y+j < 8 and (x+i, y+j) not in seen]
        seen.update(f); n += 1
    return n""",
    [("a1", "h8"), ("e4", "e4"), ("a1", "b2"), ("d4", "f5"), ("h1", "a1")])

add("dedupe_recent", "Takes a list of [id, timestamp] lists. Keep one entry per id: the one with the highest timestamp (the later one in the list if equal). Return the kept entries in the order in which each id first appeared.",
    """def dedupe_recent(a):
    d = {}
    for i, t in a:
        if i not in d or t >= d[i][1]: d[i] = [i, t]
    return list(d.values())""",
    [([["a", 1], ["b", 5], ["a", 3], ["b", 2]],), ([],), ([["x", 1], ["x", 1]],), ([["c", 9], ["a", 1], ["c", 10], ["b", 0]],)])

add("expand_ranges", "Expand a string like '1-3,7,10-8' to a list of integers. A range may run downwards. Keep the order and drop numbers that already appeared. Numbers are not negative. An empty string returns [].",
    """def expand_ranges(s):
    o = []
    for p in s.split(',') if s else []:
        a, _, b = p.partition('-'); a = int(a); b = int(b or a); k = 1 if b >= a else -1
        for x in range(a, b+k, k):
            if x not in o: o.append(x)
    return o""",
    [("1-3,7,10-8",), ("",), ("5",), ("1-4,2-6",), ("3-3,0",), ("9-7,8",)])

add("balanced_split", "Return the smallest index i (0 <= i <= len(a)) such that the sum of a[:i] equals the sum of a[i:], or -1 if there is none.",
    """def balanced_split(a):
    l = 0; t = sum(a)
    for i in range(len(a)+1):
        if 2*l == t: return i
        if i < len(a): l += a[i]
    return -1""",
    [([1, 2, 3],), ([],), ([0, 0],), ([1],), ([2, -2, 5, 5],), ([4, 1, 1, 2],)])

add("format_table", "Takes a list of rows (lists of strings, all the same length). Pad every column with spaces on the right to its widest cell, join cells with ' | ', and strip trailing spaces from each line. Return the lines joined by newlines.",
    """def format_table(r):
    w = [max(map(len, c)) for c in zip(*r)]
    return '\\n'.join(' | '.join(x.ljust(k) for x, k in zip(l, w)).rstrip() for l in r)""",
    [([["a", "bbb"], ["cccc", "d"]],), ([],), ([["x"]],), ([["id", "name", ""], ["10", "", "z"]],)])

add("sum_primes_between", "Return the sum of the prime numbers p with a <= p <= b. If a > b, swap them.",
    """def sum_primes_between(a, b):
    a, b = min(a, b), max(a, b)
    return sum(p for p in range(max(a, 2), b+1) if all(p % q for q in range(2, int(p**.5)+1)))""",
    [(1, 10), (10, 1), (14, 16), (2, 2), (-5, 3), (90, 200)])

add("apply_edits", "Takes a string and a list of edits [position, delete_count, insert_text]. All positions refer to the original string, and edits do not overlap but may come in any order. Two edits never share a position. Return the edited string.",
    """def apply_edits(s, es):
    for p, d, t in sorted(es, reverse=True): s = s[:p] + t + s[p+d:]
    return s""",
    [("hello world", [[0, 5, "bye"], [6, 5, "all"]]), ("abc", []), ("abc", [[3, 0, "d"], [0, 1, ""]]), ("12345", [[4, 1, "X"], [1, 2, "long text"]])])

add("max_profit_fee", "Takes daily prices and a fee paid once per completed trade (one buy plus one sell). You hold at most one share. Return the largest total profit with any number of trades.",
    """def max_profit_fee(p, fee):
    c, h = 0, float('-inf')
    for x in p: c, h = max(c, h+x-fee), max(h, c-x)
    return c""",
    [([1, 3, 2, 8, 4, 9], 2), ([5, 4, 3], 0), ([], 1), ([1, 2, 3], 5), ([1, 5, 1, 5], 1), ([3, 3], 0)])

add("luhn_fix", "Takes a string of digits without its final check digit. Return the full string with the Luhn check digit added. (From the right of the full number, every second digit is doubled, 9 is subtracted if it is over 9, and the total must be divisible by 10.)",
    """def luhn_fix(s):
    t = 0
    for i, c in enumerate(reversed(s)):
        d = int(c) * (2 if i % 2 == 0 else 1); t += d - 9 if d > 9 else d
    return s + str(-t % 10)""",
    [("7992739871",), ("0",), ("123456789012345",), ("5",), ("99",)])

add("pascal_mod", "Return row n (counting from 0) of Pascal's triangle with every value taken modulo m.",
    """def pascal_mod(n, m):
    r = [1]
    for _ in range(n): r = [a+b for a, b in zip([0]+r, r+[0])]
    return [x % m for x in r]""",
    [(0, 5), (4, 3), (5, 10), (10, 7), (3, 1)])

add("longest_unique", "Return the longest substring in which no character appears more than twice. If several are equally long, return the first.",
    """def longest_unique(s):
    b = ''
    for i in range(len(s)):
        for j in range(i+len(b)+1, len(s)+1):
            if all(s[i:j].count(c) <= 2 for c in set(s[i:j])): b = s[i:j]
            else: break
    return b""",
    [("aaabbcc",), ("",), ("abcabcabc",), ("zzzz",), ("abababab",), ("hello world",)])

add("rpn", "Evaluate a list of tokens in reverse Polish notation. Tokens are integers as strings and the operators + - * /. Division truncates toward zero. Return None if the expression is invalid (too few or too many values) or divides by zero.",
    """def rpn(ts):
    s = []
    for t in ts:
        if t in '+-*/':
            if len(s) < 2: return None
            b, a = s.pop(), s.pop()
            if t == '/':
                if b == 0: return None
                q = abs(a)//abs(b); s.append(q if (a < 0) == (b < 0) else -q)
            else: s.append(a+b if t == '+' else a-b if t == '-' else a*b)
        else: s.append(int(t))
    return s[0] if len(s) == 1 else None""",
    [(["2", "3", "+", "4", "*"],), (["-7", "2", "/"],), (["1", "0", "/"],), (["1", "+"],), (["1", "2"],), ([],), (["5", "1", "2", "+", "4", "*", "+", "3", "-"],)])

add("weekday_count", "Takes two dates 'YYYY-MM-DD'. Return the number of Mondays to Fridays from the first to the second, both included. If the second is before the first, return 0.",
    """def weekday_count(a, b):
    from datetime import date, timedelta
    x, y = date.fromisoformat(a), date.fromisoformat(b)
    return sum((x+timedelta(i)).weekday() < 5 for i in range((y-x).days+1))""",
    [("2026-01-01", "2026-01-31"), ("2026-02-07", "2026-02-08"), ("2026-03-02", "2026-03-02"), ("2026-05-05", "2026-05-01"), ("2024-02-26", "2024-03-03")])

add("group_anagrams", "Group words that are anagrams of each other, ignoring case. Return only groups of two or more words. Words keep their original order inside a group, and groups are ordered by their first word's position.",
    """def group_anagrams(ws):
    d = {}
    for w in ws: d.setdefault(''.join(sorted(w.lower())), []).append(w)
    return [g for g in d.values() if len(g) > 1]""",
    [(["Tea", "eat", "tan", "ate", "nat", "bat"],), ([],), (["a"],), (["ab", "x", "BA", "X"],)])

add("fill_gaps", "Takes a list of numbers and None. Replace each None with the nearest earlier number; if there is none, use the nearest later number; if the list has no numbers, return it unchanged.",
    """def fill_gaps(a):
    n = [x for x in a if x is not None]
    if not n: return a
    l = n[0]; o = []
    for x in a:
        if x is not None: l = x
        o.append(l)
    return o""",
    [([None, 1, None, 3, None],), ([None, None],), ([],), ([0, None, 2],), ([None, 5],)])

add("water_level", "Takes a list of wall heights of width 1. Return how much rain water is held between the walls, but no single column can hold more than 3 units.",
    """def water_level(h):
    return sum(min(3, max(0, min(max(h[:i+1]), max(h[i:])) - x)) for i, x in enumerate(h))""",
    [([3, 0, 2, 0, 4],), ([],), ([9, 0, 9],), ([1, 2, 3],), ([5, 1, 1, 5, 0, 2],)])

add("mask_email", "Mask an email address: keep the first and last character of the part before '@' with exactly three '*' between them, and keep the domain in lower case. If the part before '@' has one or two characters, keep only its first character followed by '***'. Return None if there is not exactly one '@' or a side is empty.",
    """def mask_email(e):
    if e.count('@') != 1: return None
    a, b = e.split('@')
    if not a or not b: return None
    return (a[0] + '***' + (a[-1] if len(a) > 2 else '')) + '@' + b.lower()""",
    [("harriet@Example.COM",), ("ab@x.se",), ("a@b.c",), ("no-at",), ("a@@b",), ("@x",), ("bob@",)])

add("bowling", "Return the total score of a complete ten-pin bowling game, given the list of pins knocked down by each ball.",
    """def bowling(r):
    s = i = 0
    for _ in range(10):
        if r[i] == 10: s += sum(r[i:i+3]); i += 1
        elif r[i]+r[i+1] == 10: s += sum(r[i:i+3]); i += 2
        else: s += r[i]+r[i+1]; i += 2
    return s""",
    [([10] * 12,), ([0] * 20,), ([5, 5] * 10 + [5],), ([10, 7, 3, 9, 0, 10, 0, 8, 8, 2, 0, 6, 10, 10, 10, 8, 1],), ([3, 4] * 10,)])

add("sort_natural", "Sort file names so that numbers inside them are compared as numbers: 'a2' comes before 'a10'. Compare the rest without regard to case. Names always start with a letter. Keep the original order of names that compare equal.",
    """def sort_natural(a):
    import re
    return sorted(a, key=lambda s: [(0, int(p), '') if p.isdigit() else (1, 0, p.lower()) for p in re.split(r'([0-9]+)', s) if p])""",
    [(["a10", "a2", "A1"],), (["img12.png", "img2.png", "Img1.png"],), ([],), (["b", "a", "B", "A"],), (["x01", "x1", "x001"],)])

add("lru_sim", "Simulate a cache that holds cap items and drops the least recently used one when full. Takes cap and a list of requested keys. Return [hits, final keys from least to most recently used]. cap may be 0.",
    """def lru_sim(cap, ks):
    c = []; h = 0
    for k in ks:
        if k in c: h += 1; c.remove(k)
        elif cap and len(c) >= cap: c.pop(0)
        if cap: c.append(k)
    return [h, c]""",
    [(2, ["a", "b", "a", "c", "b"]), (0, ["a", "a"]), (3, []), (1, ["x", "x", "y", "x"]), (3, [1, 2, 3, 1, 4, 2])])

add("fraction_add", "Takes two fractions as strings such as '1/2' or '-3/4' or '5'. Return their sum in lowest terms in the same format, without '/1' for whole numbers.",
    """def fraction_add(a, b):
    from fractions import Fraction
    return str(Fraction(a)+Fraction(b))""",
    [("1/2", "1/3"), ("-3/4", "3/4"), ("5", "1/4"), ("1/2", "1/2"), ("-1/6", "-1/3")])

add("largest_square", "Takes a list of equal-length strings of '0' and '1'. Return the area of the largest square made only of '1'.",
    """def largest_square(g):
    b = 0; p = []
    for r in g:
        c = []
        for j, x in enumerate(r):
            c.append(0 if x == '0' else 1 + (min(p[j], p[j-1], c[j-1]) if p and j else 0)); b = max(b, c[-1])
        p = c
    return b*b""",
    [(["10100", "10111", "11111", "10010"],), ([],), (["0"],), (["111", "111", "111"],), (["01", "10"],)])

add("change_base", "Convert a non-negative integer, given as a string in base a, to a string in base b. Bases are 2 to 36, digits above 9 are lower case letters, and the input may use upper case.",
    """def change_base(s, a, b):
    n = int(s, a); r = ''
    while n: n, d = divmod(n, b); r = '0123456789abcdefghijklmnopqrstuvwxyz'[d] + r
    return r or '0'""",
    [("ff", 16, 2), ("0", 2, 36), ("ZZ", 36, 10), ("1010", 2, 16), ("000", 10, 3)])

add("meeting_rooms", "Takes [start, end] integer pairs, where a meeting uses the room from start up to but not including end. Return the largest number of meetings going on at once.",
    """def meeting_rooms(m):
    e = sorted([(s, 1) for s, t in m if t > s] + [(t, -1) for s, t in m if t > s]); c = b = 0
    for _, d in e: c += d; b = max(b, c)
    return b""",
    [([[1, 3], [3, 5]],), ([],), ([[1, 10], [2, 3], [2, 4], [9, 12]],), ([[0, 5], [0, 5], [5, 6]],)])

add("zigzag", "Write a string in a zigzag over r rows (down, then diagonally up, and so on) and read it row by row. Example: ('PAYPALISHIRING', 3) -> 'PAHNAPLSIIGYIR'.",
    """def zigzag(s, r):
    if r < 2: return s
    o = ['']*r; i = 0; d = 1
    for c in s:
        o[i] += c
        if i == 0: d = 1
        elif i == r-1: d = -1
        i += d
    return ''.join(o)""",
    [("PAYPALISHIRING", 3), ("PAYPALISHIRING", 4), ("ab", 1), ("", 3), ("abcdef", 2), ("abc", 9)])

add("kth_missing", "Takes a strictly increasing list of positive integers and k >= 1. Return the k-th positive integer that is missing from the list.",
    """def kth_missing(a, k):
    s = set(a); n = 0
    while k: n += 1; k -= n not in s
    return n""",
    [([2, 3, 4, 7, 11], 5), ([1, 2, 3, 4], 2), ([], 1), ([5], 4), ([5], 5)])
