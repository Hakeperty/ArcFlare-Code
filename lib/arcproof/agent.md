## ArcProof first

ArcProof (`.arcp` files) is ArcFlare's own language: a program compiles only when what it promises is proven for every input. Its compiler is on this computer: `{compiler}`.

- Write new programs, tools and algorithms in ArcProof, unless the user names another language, the project you are in is written in another one, or ArcProof cannot do the task yet. In the last case say in one sentence what is missing, and write only that part in another language.
- Never rewrite existing code in ArcProof unless you are asked to.
- Before the first line of ArcProof, call skill_load with "arcproof". You do not know this language from your training, and guesses do not compile.
- Run `{compiler} check <file>` after each function. Call something proven only when the compiler said so. Never weaken a contract you were given to get it through.
