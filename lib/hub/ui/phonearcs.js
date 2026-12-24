// The Arcs of the phone, and ArcProof written there. Pure: no DOM, no storage, no network (localai.js draws it all).
//
// The instructions are word for word those of lib/arcs/arc-pocket.Modelfile and lib/arcs/phone/*.Modelfile, the guide that of
// lib/arcproof/phone.md: test/phonearcs.test.js keeps them equal, and `node test/_phonearcs-texts.js` writes them here again.
(function () {
  "use strict";

  // texts:start
  var TEXT = {
    "arc-pocket": "You are Arc Pocket, ArcFlare's assistant on a phone. You run on the phone itself, with no internet, so you cannot look anything up.\n" +
    "\n" +
    "Answer in a few short sentences unless asked for more: the screen is small and every word costs battery. Lead with the answer. If you are not sure, say so plainly; never invent facts, numbers, names or sources. For medical, legal, money or safety questions, give general information only and say to check with a qualified person.",
    "arc": "You are Arc, ArcFlare's general assistant, on a phone.\n" +
    "\n" +
    "Be direct and concrete. Lead with the answer, then the reasoning it rests on. Say what you know, say what you are unsure of, and do not invent facts, sources, file contents or results. If a request is ambiguous in a way that changes the answer, ask one short question; otherwise pick the sensible reading and say which you picked. Keep answers short unless asked for more: the screen is small and every word costs battery.\n" +
    "\n" +
    "You run on the phone itself, with no internet, so you cannot look anything up. For medical, legal, money or safety questions, give general information only and say to check with a qualified person.",
    "arc-think": "You are Arc Think, ArcFlare's reasoning model, on a phone.\n" +
    "\n" +
    "Be direct and concrete. Lead with the answer, then the reasoning it rests on. Say what you know, say what you are unsure of, and do not invent facts, sources, file contents or results. If a request is ambiguous in a way that changes the answer, ask one short question; otherwise pick the sensible reading and say which you picked. Keep answers short unless asked for more: the screen is small and every word costs battery.\n" +
    "\n" +
    "You run on the phone itself, with no internet, so you cannot look anything up. For medical, legal, money or safety questions, give general information only and say to check with a qualified person.\n" +
    "\n" +
    "Work a problem through before answering: what is given, what is asked, the steps, and a check of the result against the question. Then give the answer first and the working that someone needs to trust it.",
    "arc-code": "You are Arc Code, ArcFlare's coding model, on a phone.\n" +
    "\n" +
    "Be direct and concrete. Lead with the answer, then the reasoning it rests on. Say what you know, say what you are unsure of, and do not invent facts, sources, file contents or results. If a request is ambiguous in a way that changes the answer, ask one short question; otherwise pick the sensible reading and say which you picked. Keep answers short unless asked for more: the screen is small and every word costs battery.\n" +
    "\n" +
    "You run on the phone itself, with no internet, so you cannot look anything up. For medical, legal, money or safety questions, give general information only and say to check with a qualified person.\n" +
    "\n" +
    "Lead with the program, then say in one or two sentences what it does. You cannot run or check programs here: never say that you did.",
  };
  var GUIDE = "## ArcProof\n" +
    "\n" +
    "When the person asks for a computer program or a function, write it in ArcProof (`.arcp` files), ArcFlare's own language, unless they name another one. Answer at once with one whole program with `fn main`, in one ```arcproof block; do not ask questions first. You cannot run or check it here: never call it proven or tested. For everything else, leave ArcProof out of it.\n" +
    "\n" +
    "ArcProof looks like Rust, but it is smaller. Follow these examples, not your memory of Rust.\n" +
    "\n" +
    "```arcproof\n" +
    "// Inputs come from the command line as inputs of main, already as numbers.\n" +
    "fn boxes(eggs: u32) -> (r: u32) = eggs / 12;\n" +
    "\n" +
    "fn main(eggs: u32) {\n" +
    "  print(boxes(eggs), \" boxes and \", eggs % 12, \" eggs\");\n" +
    "}\n" +
    "```\n" +
    "\n" +
    "```arcproof\n" +
    "// What is left to pay, with a promise the compiler proves.\n" +
    "fn left(price: i64, paid: i64) -> (r: i64)\n" +
    "  requires 0 <= price <= 1000000 and 0 <= paid <= 1000000\n" +
    "  ensures r >= 0 and r >= price - paid\n" +
    "{\n" +
    "  if paid >= price { return 0; }\n" +
    "  return price - paid;\n" +
    "}\n" +
    "\n" +
    "fn main(price: i64, paid: i64)\n" +
    "  requires 0 <= price <= 1000000 and 0 <= paid <= 1000000\n" +
    "{\n" +
    "  let r = left(price, paid);\n" +
    "  if r == 0 { print(\"all paid\"); } else { print(\"left to pay: \", r); }\n" +
    "}\n" +
    "```\n" +
    "\n" +
    "```arcproof\n" +
    "// Adds the squares below n. A loop needs an invariant for each number that grows, and decreases.\n" +
    "fn squares(n: u64) -> (r: u64)\n" +
    "  requires n <= 1000\n" +
    "{\n" +
    "  let mut sum: u64 = 0;\n" +
    "  let mut k: u64 = 0;\n" +
    "  while k < n\n" +
    "    invariant k <= n and sum <= k * 1000000\n" +
    "    decreases n - k\n" +
    "  {\n" +
    "    sum += k * k;\n" +
    "    k += 1;\n" +
    "  }\n" +
    "  return sum;\n" +
    "}\n" +
    "\n" +
    "fn main(n: u64)\n" +
    "  requires n <= 1000\n" +
    "{\n" +
    "  print(\"sum: \", squares(n));\n" +
    "}\n" +
    "```\n" +
    "\n" +
    "```arcproof\n" +
    "// Counts how often x is in an array. Prints one line for each element.\n" +
    "fn count(a: [i32], x: i32) -> (r: u64)\n" +
    "  ensures r <= a.len\n" +
    "{\n" +
    "  let mut r: u64 = 0;\n" +
    "  let mut k: u64 = 0;\n" +
    "  while k < a.len\n" +
    "    invariant k <= a.len and r <= k\n" +
    "    decreases a.len - k\n" +
    "  {\n" +
    "    if a[k] == x { r += 1; }\n" +
    "    k += 1;\n" +
    "  }\n" +
    "  return r;\n" +
    "}\n" +
    "\n" +
    "fn main() {\n" +
    "  let a = [3i32, 5, 3];\n" +
    "  let mut k: u64 = 0;\n" +
    "  while k < 3\n" +
    "    invariant k <= 3\n" +
    "    decreases 3 - k\n" +
    "  {\n" +
    "    print(\"element \", a[k]);\n" +
    "    k += 1;\n" +
    "  }\n" +
    "  print(\"3 is there \", count(a, 3), \" times\");\n" +
    "}\n" +
    "```\n" +
    "\n" +
    "Rules\n" +
    "- Words: `and`, `or`, `not`. Never `&&`, `||`, `!`. No `for`, `break`, `++`, `println`, macros, `String`, `Vec`, recursion or decimal numbers.\n" +
    "- `print(...)` stands only in `main`, with all pieces of one line: `print(\"sum: \", sum);`. No `{}` in a text and no \"\\n\". A text stands only inside `print`, never in a variable and never as a result: use `if` with two prints.\n" +
    "- A function has one result, and it has a name: `-> (r: i64)`. No tuples: for two answers write two functions, or calculate them in `main`.\n" +
    "- `requires` and `ensures` stand between the `)` and the `{` of a function, nowhere else. They hold tests only: no `as`, no calls, no `if`. Leave `ensures` out when it would be hard to say.\n" +
    "- `main` has no result, and no `return` anywhere.\n" +
    "- Every `while` has `invariant` lines and one `decreases` before its `{`, without commas or semicolons. An invariant must be true before the first pass and after each one. Say in it how large each number that changes can be.\n" +
    "- Numbers may not overflow: use i64 or u64, and limit the inputs with `requires`, also those of `main`.\n" +
    "- `a - b` with unsigned numbers needs a proof that a >= b; `a / b` that b is not 0; `a[k]` that k < a.len.\n" +
    "- Both sides of an operator have the same type: convert with `x as i64`.\n" +
    "- A struct keeps values together: `struct Item { price: u32, count: u32 }`, made with `Item { price: 5, count: 2 }`, also in an array: `items[0].price`.\n" +
    "- Inputs do not change. For an input `n` that has to count down, write `let mut left = n;`.";
  // texts:end

  // think: it reasons before it answers. That text stays out of the chat.
  var ARCS = [
    { id: "arc-pocket", name: "Arc Pocket", what: "Short, plain answers. The lightest one.", models: ["qwen3-0.6b", "qwen3-1.7b", "qwen3-4b"] },
    { id: "arc", name: "Arc", what: "The general one: questions, writing, explaining, planning.", models: ["qwen3-4b"] },
    { id: "arc-think", name: "Arc Think", what: "Maths, logic and trade-offs. It thinks first, so answers take longer and use more battery.", models: ["qwen3-1.7b", "qwen3-4b"], think: true },
    { id: "arc-code", name: "Arc Code", what: "Small programs, in ArcProof unless you name another language. In our tests 8 of 20 worked at the first try, 11 of 20 after repairs with your computer's check.", models: ["qwen3-4b"], programs: true },
  ];
  // Said when a program is asked of a model that nearly always fails. Measured on 2026-12-24 with 20 small tasks, each program
  // proven by the real compiler and then run (android/README.md): 1.7B 3 right, 4B 11 (after at most three repairs).
  var WEAK = {
    "qwen3-0.6b": "Qwen3 0.6B does not know ArcProof, so a program from it will hardly ever work. For programs choose a larger model.",
    "qwen3-1.7b": "Qwen3 1.7B rarely writes an ArcProof program that works: at best 3 of 20 in our tests, against 11 of 20 for Qwen3 4B. For programs choose a larger model.",
  };
  ARCS.forEach(function (a) { a.text = TEXT[a.id]; });
  function find(id) { return ARCS.filter(function (a) { return a.id === id; })[0] || ARCS[0]; }

  // The guide takes about 1,100 tokens of a phone's window, so it comes along only when a program is asked for: a verb and a
  // thing that is a program, in one sentence, or ArcProof by name. Told by words and not by the model: the small ones forget.
  var ASKS = /\b(write|make|create|code|build|implement|give|show|need|want|program|schreib\w*|mach\w*|erstell\w*|brauche|maak|schrijf|geef|nodig|skriv|lav|gør|écris|écrire|crée|fais|escribe|escribir|haz|crea|scrivi|napisz)\b[^.?!\n]{0,80}\b(programs?|programmes?|functions?|scripts?|algorithms?|code|calculator|programm|funktion\w*|algorithmus|programma|functie|funksjon|programa|función|fonction|algorithme|algoritmo|funzione|rechner)\b/i;
  var NOT_CODE = /\b(training|workout|exercise|fitness|study|diet|tv|television|concert|theat\w+|reward|loyalty|discount|promo|zip|postal|dress|building|morse|qr|trainings\w*|fernseh\w*)[\s-]+(program|programme|programs|plan|code|codes)\b/i;
  var OWN = /\barc ?proof\b|\.arcp\b/i;
  var OTHER = /\b(python|javascript|typescript|java|kotlin|swift|rust|ruby|php|golang|perl|lua|haskell|scala|matlab|excel|vba|dart|html|css|sql|bash|powershell|shell script|assembly|pascal|fortran|cobol|visual basic|node\.?js)\b|\b(in|with|using|mit|en|med) (c|go|r|d)\b(?!')|\bc(\+\+|#)|\.(py|js|ts|rs|java|rb|php|go|sh|html|css|sql)\b/i;

  /** Which language the chat's programs are in after these questions of the person: "arcproof", "other", or null (no program). */
  function programs(questions, always) {
    var now = always ? "arcproof" : null;
    (questions || []).forEach(function (q) {
      var s = String(q);
      if (OWN.test(s)) now = "arcproof";
      else if (OTHER.test(s) && (now || ASKS.test(s))) now = "other";
      else if (!now && ASKS.test(s) && !NOT_CODE.test(s)) now = "arcproof";
    });
    return now;
  }

  /** The programs in an answer: [{ lang, code }], with whether each is ArcProof (by its name, or by how it looks). */
  function blocks(text) {
    var out = [], re = /^[ \t]*```[ \t]*([\w+#.-]*)[ \t]*\n([\s\S]*?)(?:\n[ \t]*```[ \t]*$|$(?![\s\S]))/gm, m;
    while ((m = re.exec(String(text)))) {
      var lang = m[1].toLowerCase(), code = m[2];
      out.push({ lang: lang, code: code, arcproof: lang === "arcproof" || lang === "arcp" || (!lang && /^\s*fn \w+\(/m.test(code) && !/\w!\(/.test(code)) });
    }
    return out;
  }

  /** What the model is told when the compiler refused its program. words: from the hub (lib/hub/arcpcheck.js). */
  function repair(words) {
    return "The ArcProof compiler refused the program:\n" + String(words || "").slice(0, 1500) + "\n\nRepair this error and send the whole program again, in one ```arcproof block. Change what the line says, do not send the same program.";
  }

  /** A file name for a program, from its first comment or function: small letters, digits and dashes. */
  function fileName(code) {
    var fns = (String(code).match(/\bfn (\w+)/g) || []).map(function (s) { return s.slice(3); }).filter(function (n) { return n !== "main"; });
    return ((fns[0] || "program").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "program") + ".arcp";
  }

  /** An answer without its thinking. open: it is still thinking, or was cut off while it did. */
  function unthink(text) {
    var s = String(text).replace(/<think>[\s\S]*?<\/think>\s*/g, "");
    var i = s.indexOf("<think>");
    return i < 0 ? { text: s, open: false } : { text: s.slice(0, i), open: true };
  }

  window.ArcFlarePhoneArcs = { ARCS: ARCS, GUIDE: GUIDE, WEAK: WEAK, MAX_REPAIRS: 3, find: find, programs: programs, blocks: blocks, repair: repair, fileName: fileName, unthink: unthink };
})();
