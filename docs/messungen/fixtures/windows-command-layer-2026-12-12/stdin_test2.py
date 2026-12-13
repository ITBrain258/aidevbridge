import subprocess, sys, os, time, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
from stdin_test import trial
echo = "$r=New-Object IO.StreamReader([Console]::OpenStandardInput());while(($l=$r.ReadLine()) -ne $null){[Console]::Out.WriteLine($l);[Console]::Out.Flush()}"
trial("ps51 $input", h.ps_line("foreach($l in $input){[Console]::Out.WriteLine($l);[Console]::Out.Flush()}"))
trial("ps51 -InputFormat Text", "powershell -NoProfile -NonInteractive -InputFormat Text -EncodedCommand " + h.encoded(echo))
trial("ps51 raw ReadFile 1 byte", h.ps_line("$s=[Console]::OpenStandardInput();$b=New-Object byte[] 1;$a=New-Object Collections.Generic.List[byte];while($s.Read($b,0,1) -eq 1){if($b[0] -eq 10){[Console]::Out.WriteLine([Text.Encoding]::ASCII.GetString($a.ToArray()));[Console]::Out.Flush();$a.Clear()}else{$a.Add($b[0])}}"))
trial("pwsh OpenStandardInput", "pwsh -NoProfile -NonInteractive -EncodedCommand " + h.encoded(echo))
