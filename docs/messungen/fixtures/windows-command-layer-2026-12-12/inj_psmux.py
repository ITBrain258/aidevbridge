# The injection set through the worker into psmux: set a pane title with
# select-pane -T, read #{pane_title} back as raw bytes.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS
SPECIAL = ["x;", ";", "x\\;", "a;b", "#{session_name}", "#(echo INJECTED)", "#[fg=red]x", "=inj1", "-t", "##", "a\tb"]
CASES = h.CASES + ["\u2018;echo INJECTED;\u2019", "with space\\", "two words\\\\", "\u201c&echo INJECTED&\u201d"] + SPECIAL
w = h.Worker()
code, out, err, _ = w.call("psmux", f"-L {NS} new-session -d -s inj1 -x 120 -y 30")
print(json.dumps({"new-session": code, "err": err.decode("utf-8", "replace")}), flush=True)
bad = []
for case in CASES:
    code, out, err, _ = w.call("psmux", f"-L {NS} select-pane -t =inj1 -T " + h.winquote(case))
    rc2, back, err2, _ = w.call("psmux", f'-L {NS} display-message -p -t =inj1 "#{{pane_title}}"')
    got = back.rstrip(b"\r\n")
    ok = code == 0 and got == case.encode("utf-8")
    row = {"case": case, "set_code": code, "exact": ok}
    if not ok:
        row.update({"got": got.decode("utf-8", "replace"), "err": (err or err2).decode("utf-8", "replace")[:120]})
        bad.append(case)
    print(json.dumps(row, ensure_ascii=False), flush=True)
code, out, err, _ = w.call("psmux", f'-L {NS} ls -F "#{{session_name}}"')
print(json.dumps({"sessions after": out.decode("utf-8", "replace").split(), "changed": bad}, ensure_ascii=False), flush=True)
w.call("psmux", f"-L {NS} kill-session -t =inj1")
w.close()
