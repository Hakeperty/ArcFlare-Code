# Quant benchmark

How much does a model lose in each smaller file (quant), how fast is it, and how much memory does it need? This answers
it for Qwen3.5 9B in seven quants, on a free Colab GPU.

- **Capability**: 200 tasks, marked right or wrong by code: 50 small programs, 50 maths and logic problems, 50 tool
  calls, 25 questions on a long text, 25 exact instructions. Thinking is off and the temperature is 0.
- **Loss**: tasks the largest file (Q8_0) gets right and the smaller one gets wrong, and the reverse. A difference that
  chance explains more than 1 time in 20 is shown as "no clear change".
- **Speed**: `llama-bench`, 2,048 tokens read and 256 written, mean of 5 runs. It holds only for the card it names.
- **Memory**: what the model takes on the card with room for four chats of 10K tokens.

Run it: open `quants.ipynb` in Colab and press play. Results go to the folder `arcflare-bench` in your Google Drive,
one line per task, and a second run goes on where the first stopped. On your own Linux computer with an NVIDIA card:

```sh
python3 bench/run.py --out results
```

The programs a model writes are run in a limited process (`sandbox.py`). That stops accidents, not an attacker, so use
a throwaway machine such as Colab. `python3 bench/test_bench.py` checks the checks.
