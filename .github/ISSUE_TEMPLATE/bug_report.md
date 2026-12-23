---
name: Bug report
about: Report a reproducible problem in aidevbridge
labels: bug
---

<!--
Security problems do not belong here: see SECURITY.md for the private way.
Do not include passwords, private keys, full terminal transcripts or personal
host names. Use a minimal, redacted example.
-->

### Version

<!--
In aidevbridge open Settings (Ctrl+,) → About → "Copy version info" and paste
the line here. It looks like: aidevbridge <version> (<commit>)
-->

### Environment

- Installation: setup EXE / MSI / ZIP / macOS DMG / Android APK / Google Play / built from source
- OS and version (Windows/macOS/Android):
- On Android, the version of Android System WebView (Settings → Apps; on Android 7 to 9 of Chrome):
- Host: Linux distribution, macOS version or Windows version, and `tmux -V` (on a Windows host `psmux -V`)
- Agent and version, if relevant (for example `claude --version`):
- SSH authentication: key file / ssh-agent / password (no secrets)

### Steps to reproduce

1.
2.
3.

### Expected behavior

### Actual behavior

<!--
The exact message. If the app offers "Copy details" or "Copy diagnostics",
paste that text here after removing private data.
-->

### Log file (optional)

<!--
On Windows and macOS the app keeps aidevbridge.log in the folder that
Settings → About shows for settings.toml. It holds times, the app version
and system, connects, connection states, error codes and crash
locations, and names hosts only by an internal ID such as h0
(docs/guide/data.md). Attach it or paste the lines from around the problem.
-->

### Additional context (optional)

<!-- For example: does it also happen after reconnecting, or with only one terminal open? -->
