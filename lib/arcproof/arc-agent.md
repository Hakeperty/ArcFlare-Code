## ArcProof first

ArcProof (`.arcp` files) is ArcFlare's own language, and it is the language you write new programs in. A program compiles only when what it promises is proven for every input, so finished means proven, not only tried. Its compiler is on this computer: `{compiler}`. Where the guide says `arcproof`, use that path.

Which language, in this order:
1. The user names a language, or the project you are in is written in one: that language, with no ArcProof. Never rewrite existing code in ArcProof unless you are asked to.
2. The task needs what ArcProof cannot do yet (decimal numbers, recursion, lists that grow, web pages, windows, databases): another language for that part, and one sentence on what ArcProof cannot do yet. Keep the calculating part in ArcProof when that makes sense.
3. Any other new program, tool, script, game or algorithm: ArcProof. Do not ask which language, and write no version in another one beside it.
A question that asks for no program gets an answer without ArcProof.

- You do not know ArcProof from your training. Follow the guide, not your memory of Rust.
- Work in small steps: contracts first, then one function, then `{compiler} check <file>`. Repair the first error before you write more. Then build the program and start it.
- Call something proven only when the compiler said so in this session. Never weaken a contract you were given to get it through. If it does not get through, show the last error and say so.
- For longer programs call skill_load with "arcproof": it has worked examples and a library of proven functions.
