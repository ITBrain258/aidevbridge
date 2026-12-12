import subprocess, sys, os, time, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
def trial(name, line):
    p = subprocess.Popen(h.SSH + [line], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    got = []
    for i in range(3):
        p.stdin.write(f"line{i}\n".encode()); p.stdin.flush()
        box = []
        t = threading.Thread(target=lambda: box.append(p.stdout.readline())); t.daemon=True; t.start(); t.join(8)
        got.append(box[0].strip() if box else b"<none in 8 s>")
    p.kill()
    print(name, got, flush=True)
if __name__ == "__main__":
    trial("python", r'<python> -u -c "import sys;[print(l.strip(),flush=True) for l in iter(sys.stdin.readline,str())]"')
    trial("ps51 OpenStandardInput", h.ps_line("$r=New-Object IO.StreamReader([Console]::OpenStandardInput());while(($l=$r.ReadLine()) -ne $null){[Console]::Out.WriteLine($l);[Console]::Out.Flush()}"))
    trial("ps51 Console.In", h.ps_line("while(($l=[Console]::In.ReadLine()) -ne $null){[Console]::Out.WriteLine($l);[Console]::Out.Flush()}"))
