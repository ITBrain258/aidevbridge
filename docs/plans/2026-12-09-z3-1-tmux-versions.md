# Z3.1: release more tmux versions (plan of 2026-12-09)

Roadmap item Z3.1 ([roadmap](2026-11-23-fahrplan.md), decision E5): measure
tmux 3.2a, 3.5a and 3.6a in containers on the CI runner, each with an own test
socket, and release each version with its own measurement report; measure the
default socket under 3.4 as well. Point 19's `tmux_ok` is split off as its own
small pull request.

## 1. What a measured version switches on

A version is measured when `tmux -V` answers exactly `3.0`, `3.3a`, `3.4` or
`3.6` (`src-tauri/src/tmux/inventory.rs`, `MeasuredVersion`); the server's
`#{version}` is matched the same way. Every other version gets the names-only
list with the reason `unmeasured_tmux_version`. Adding a version turns on, for
hosts with that version:

| Feature | Code | Today | Depends on |
| --- | --- | --- | --- |
| Full session list with numeric binding | `commands/inventory.rs` (list path) | all four | tmux |
| Form of the inventory command | `tmux/inventory.rs` (guarded form for 3.0) | 3.0 guarded, others direct | tmux |
| Confirmed open and history (window, pane, pane pid) | `commands/inventory.rs`, `commands.rs`, `src/state/app-state.ts` | 3.3a, 3.4, 3.6 | tmux |
| Proof that no server runs | `tmux/client.rs` | all but 3.0 | tmux |
| Default socket | `tmux/inventory.rs`, checked in the list only | 3.3a, 3.6 | tmux |
| End with check after a bound kill | `commands.rs` | all four | tmux |
| Status poll: pane titles (Codex, Grok) and `claude agents --json` | `commands/inventory.rs` poll path, `status/title.rs`, `status.rs` | all four | tmux delivers the title and the pane pid; the agent forms do not change with tmux |

Not gated by the version: the `#` rule and the refused trailing `;` for the
working directory (`tmux/session_binding.rs`), and creating a session.
Version-sensitive without a branch: the client flags allowed in
`tmux/attach_confirmation.rs`.

**The split is clean enough for containers.** Everything in the table depends
on tmux alone, except the agent status, and there tmux decides only whether a
pane title and the pane pid arrive. The title forms of Codex and Grok and the
JSON of `claude agents` are measured per agent version (Z3.3), not per tmux
version, and the 3.6 release ran without an agent too
(`messung-2026-10-11-tmux36.md`). A pane title can be set without an agent:
`integration_status_title.rs` uses a copy of `sh` named `codex`.

**One open question per version, settled by its measurement:** tmux 3.5 added
the option `allow-set-title`. A report for 3.5a and 3.6a must show that a
title set by the program in the pane still reaches `#{pane_title}` with the
app's server options, or the version is released without the title status.

## 2. What each measurement report covers

Per version, in a container on the CI runner, with an own test socket:

1. The inventory form: `tmux -V`, `#{version}`, the list and binding fields,
   golden output like the 3.6 report (`fixtures/m1-tmux-inventory/`).
2. The pane title and pane pid path, with the stand-in `codex` (see §1).
3. The no-server proof and the kill check.
4. The `#` and `;` rules for the working directory (`cwd-format-measure.sh`).
5. The default socket (only where the version is to be released for it).
6. The Rust live suites over SSH against the container: `integration_commands`,
   `integration_tmux`, `integration_pty`, `integration_preflight`,
   `integration_transport`, `integration_status_title`,
   `integration_default_socket`. They need an sshd on port 22 at the
   container's own address (the runner's own sshd holds 127.0.0.1:22) and the
   key at `~/.ssh/id_ed25519` (`tests/common/mod.rs`).

The report names the tmux source tarball and its checksum, the build
options, the container image, and the run of the workflow that produced the
raw data (kept under `docs/messungen/fixtures/`).

## 3. Order

1. **`tmux_ok` (point 19), own PR.** Today first run shows a tick whenever a
   version was read (`src/views/first-run.ts`), also for tmux 2.8, which
   `preflight.rs` blocks. Fix: a `tmux_ok` field in `PreflightReportDto` from
   the backend's existing "too old" rule, used by first run; the frontend
   compares no versions (`first-run.ts` forbids it).
2. **Measuring job.** A manual workflow (not a required check) that builds
   tmux from a pinned source tarball in a Debian container with sshd, runs
   the helpers and the live suites against it, and uploads the raw data.
   `scripts/m1-tmux-inventory.py` accepts only 3.0 and 3.4 as
   `--expected-version`; widen it.
3. **Pilot: 3.6a**, the step nearest to the measured 3.6. Report, then the code
   change (`MeasuredVersion`, the version match, the tests that pin today's
   set: `inventory/tests.rs`, `commands/tests.rs`), a CHANGELOG entry and the
   user guide's list of versions.
4. **3.5a** (with `allow-set-title`), then **3.2a**, each as the pilot.
5. **Default socket under 3.4**: same job with tmux 3.4.
6. **Live run on both VMs** before the release that ships it.

## 4. Not in this plan

Agent status forms (Z3.3), the concurrent list (Z3.2, which uses these
containers afterwards), tmux older than 3.0, and the 3.3a evidence gap (3.3a
has no measurement report of its own; the MVP spec addendum of 2026-09-15 and
an inline test literal carry it).
