# Documentation

## Use aidevbridge

- [Install and check a download](guide/install.md)
- [Set up a host and choose which sessions to show](guide/hosts.md)
- [Read agent status and see which versions were tested](guide/agents.md)
- [Find or remove stored data](guide/data.md)
- [Check known limits](guide/limits.md) and the [changelog](../CHANGELOG.md)

## Contribute

Start with the [architecture](../ARCHITECTURE.md) and
[build and test guide](guide/building.md). The [contributor guide](../CONTRIBUTING.md)
explains isolated settings, test hosts and the live window run. For a
private security report, follow [SECURITY.md](../SECURITY.md).

### What still needs work

The [status table](stand.md#open-points) assigns stable numbers to open
work, decisions and completed items. Some useful starting points follow.

| Area | Work to verify | Status item |
| --- | --- | --- |
| Windows | Install from the public instructions and check the package submission steps | 5 |
| Android | Review the device checks, Play testing and the next dependency update | 11, 12 |
| New session | Check the remaining dialog and accessibility cases | 22 |
| CI | Investigate jobs that never acquire a runner and cold Android builds | 29 |

### Historical measurements

The [measurements](messungen/) include older German field notes and their
fixtures. The early [error profile](../scripts/m1-error-profile.py) and
[Claude hook experiment](../scripts/m1-claude-hooks.py) document the original
setup. The checkout lacks `m1-snapshot-session.py` and `m1-probe-agents.py`,
so it cannot reproduce the full setup. The
[tmux inventory](../scripts/m1-tmux-inventory.py) and shell fixtures are
still part of the [tmux matrix](../.github/workflows/tmux-versions.yml).

## Maintain a release

Follow the [release sequence](../CONTRIBUTING.md#releases). Use the
[license guide](lizenzen-pflegen.md) for dependency changes, the
[release notes](release/notes/) for short summaries and the
[winget instructions](winget-publishing.md) for Windows manifests.
