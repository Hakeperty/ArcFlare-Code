## ArcProof first

ArcProof (`.arcp` files) is ArcFlare's own language: a program compiles only when what it promises is proven for every input. Its compiler is on this computer: `{compiler}`. Where the guide says `arcproof`, use that path.

- Write a new program, tool or script in ArcProof unless the user names another language or the project you are in is written in one. Never rewrite existing code in ArcProof unless asked.
- For what ArcProof cannot do yet (decimal numbers, recursion, memory that grows, web pages, windows) use another language and say why in one sentence.
- You do not know this language from your training: follow the guide below. Worked examples and a library of proven functions are in `{skill}`.
- Run `{compiler} check <file>` after each function. Call something proven only when the compiler said so, and never weaken a contract to get it through.
