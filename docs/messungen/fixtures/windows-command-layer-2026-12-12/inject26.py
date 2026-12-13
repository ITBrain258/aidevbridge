# The 26 arguments of finding 1 (harness CASES plus the four of extra.py)
# through B, B2, A, A2 and D to the argv echo, with a count per candidate.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
h.CASES[:] = h.CASES + ["\u2018;echo INJECTED;\u2019", "with space\\", "two words\\\\",
                        "\u201c&echo INJECTED&\u201d"]
results = h.section_inject()
changed = {}
for case, row in results.items():
    for cand, ok in row.items():
        if not ok:
            changed.setdefault(cand, []).append(case)
print(json.dumps({"cases": len(results),
                  "changed": {c: len(v) for c, v in changed.items()},
                  "changed_values": changed}, ensure_ascii=False), flush=True)
