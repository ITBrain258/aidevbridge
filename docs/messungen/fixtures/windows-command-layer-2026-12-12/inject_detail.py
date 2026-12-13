# For the values B and B2 changed: what reached the echo, and whether the
# word INJECTED appeared outside the echo's base64 (a command that ran).
import sys, os, json, base64
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
CASES = ["", "a';echo INJECTED;'", "feat|x$(id)", 'x" & echo INJECTED & "', "tail\\",
         'a\\"b', 'quote"inside', "semi;colon", "$env:USERNAME", "`$(echo INJECTED)",
         "#{session_name}", "--%", "@args", "with space\\", "two words\\\\",
         "\u201c&echo INJECTED&\u201d", "\u2018;echo INJECTED;\u2019"]


def run(line):
    code, out, err, _ = h.ssh(line)
    text = out.decode("utf-8", "replace").strip().splitlines()
    echo = None
    rest = []
    for l in text:
        try:
            echo = json.loads(base64.b64decode(l, validate=True).decode("utf-8"))
        except Exception:
            rest.append(l)
    e = err.decode("utf-8", "replace").strip().splitlines()
    return {"exit": code, "argv": echo, "other_stdout": rest[:3],
            "INJECTED_ran": any("INJECTED" in l for l in rest),
            "stderr": (e[0][:120] if e else "")}


for case in CASES:
    b = run(f'{h.PYTHON} "{h.ECHO}" "{case}"')
    b2 = run(f"{h.PYTHON} {h.winquote(h.ECHO)} {h.winquote(case)}")
    print(json.dumps({"case": case, "B": b, "B2": b2}, ensure_ascii=False), flush=True)
