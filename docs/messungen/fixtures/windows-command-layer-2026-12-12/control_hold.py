import subprocess, sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
p = subprocess.Popen(h.SSH + [f"psmux -L {h.NS} -C attach -t =s5"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(float(sys.argv[1]))
p.stdin.close(); p.kill()
