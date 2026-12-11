---
title: "One-command user experience: `sdlc launch`, persistent PATH setup, a sourceable init.sh, managed skill install, and a quick-start README"
priority: high
authoredBy: Claude Code session (llm repository)
fromRepository: llm
---

## Observed need

Found while trying to start `sdlc-claude-entry` in the `llm` repository, bound to bundle 0.16.0-03ae34304f52:

1. **Launch is not discoverable.** The 0.16.0 bind deleted `.sdlc/scripts/launch.mjs`. The only launcher is `node ~/.sdlc/<id>/scripts/launch.mjs`, which hard-codes a bundle id that changes with every release. `sdlc --help` lists no launch command.
2. **PATH setup is per terminal and easy to get wrong.** `./scripts/init.mjs` (the executable form) prints PATH code to stdout and changes nothing; the user ran it, then `which sdlc` said "not found". The working form is `eval "$(node scripts/init.mjs)"`, which has to be repeated in every terminal. A child process cannot change its parent's PATH, so the script cannot fix this alone.
3. **The skill link goes stale silently.** `install.mjs --skill <dir>` is opt-in and `init`/`bind` never offer it. On the observed machine `~/.claude/skills/sdlc/SKILL.md` links into a pre-bundle source checkout and `~/.cline/skills/sdlc/SKILL.md` is a plain copy from Nov 27, so neither follows the bound bundle. Repositories may also want the skill inside the repository rather than the home directory.
4. **The README is a reference, not a way in.** `README.md` (877 lines) opens with the installed-model internals. Install, init, bootstrap, launch and migrate each have a section, but no page tells a new user the few commands that take them from a clone to a running orchestrator.

## Required behavior

### Conventions shared by every command

- **Naming.** Subcommands of `sdlc` are verbs (`sdlc launch`, `sdlc skill install`). Actions of `scripts/init.mjs` are flags (`--persist`). Both forms are kept as written.
- **Error and status format.** Every failure is one line on stderr in the fixed shape `sdlc: <what failed>; fix: <command>`. Tests assert the fix text, not only the status.
- **Output streams.** Status output (`doctor`, `skill status`, `--dry-run`, `--help`) goes to stdout. Prompts, notes and errors go to stderr.
- **Shared JSON schema.** `sdlc doctor --json` and `sdlc skill status --json` emit the same envelope: `{"checks":[{"name":"<path|launch|skill:<dir>>","status":"ok|warn|fail","message":"<text>","fix":"<command>|null"}]}`. `skill status` lists one `skill:<dir>` check per remembered directory.
- **Exit codes.**

  | code | meaning |
  |---|---|
  | 0 | success; also `--persist --ci` (a no-op that says so), and `doctor` with no `fail` line |
  | 1 | operational failure: bundle missing, unwritable or unpaired profile, a `fail` line in `doctor`, a regular file refused by `skill install` |
  | 2 | usage error: unknown flag, `--yes` with `--ci`, `--repository` given twice, missing value; usage text on stderr |
  | 3 | not bound: no binding for the repository (`sdlc launch`, `sdlc skill install`) |
  | 4 | declined: the prompt was answered `n`, or ended without an answer (EOF or no tty) without `--yes` |

  Exit codes that `launch.mjs` returns after it starts pass through unchanged, so a launcher code can equal 1 to 4; only the codes above are sdlc's own.
- **Signals.** Commands that start a child keep stdin, stdout and stderr inherited (no pipe), so `claude` keeps the TTY. They forward SIGINT, SIGTERM, SIGHUP and SIGQUIT to the child, and when the child dies by a signal the command re-raises that signal on itself, so the parent shell reports 130 for SIGINT and 143 for SIGTERM.

### R1. `sdlc launch`

`sdlc launch [--repository <path>] [<launch.mjs options>] [-- <extra claude arguments>]` runs `scripts/launch.mjs` of the bundle the shim chose for the repository (the bound one), passing every argument through unchanged, with the working directory, standard streams, exit status and signals forwarded as in the conventions above. The user never names a bundle id or path.

- `--repository` is consumed once: `sdlc launch` uses it to pick the binding and forwards the same single value to `launch.mjs`. Given twice, exit 2.
- `sdlc launch --help` lists the launch options, points at `sdlc config` for their defaults and exits 0 on stdout.
- Without a binding it exits 3 with exactly this line on stderr, and the launcher does not start:

  `sdlc: no sdlc binding for <path>; fix: sdlc bind`

### R2. Persistent PATH

`scripts/init.mjs --persist [--shell bash|zsh|sh] [--profile <file>] [--yes | --ci] [--dry-run] [--remove]` writes one marked block into the user's shell startup file that puts `<home>/bin` on PATH.

- The block is delimited by `# >>> sdlc >>>` and `# <<< sdlc <<<` and derives the home as `${SDLC_HOME:-$HOME/.sdlc}`.
- **Shell choice.** `--shell` defaults from the basename of `$SHELL` (not from the shell running the script). The detected or given shell is printed on stderr. Without `--profile`: bash selects `~/.bashrc`, zsh selects `~/.zshrc`, anything else selects `~/.profile`. The chosen file is printed on stderr. `--profile <file>` overrides.
- **Prompt and flags.**
  - Without `--yes` the question is read from `/dev/tty`, never from stdin (stdin may be the `eval` pipe). If no tty can be opened, the question is printed, nothing is written, and the exit code is 4.
  - At the prompt, `y` writes; `n`, EOF or an empty answer writes nothing and exits 4.
  - `--yes` answers yes without asking. `--ci` never prompts and never writes; `--persist --ci` exits 0 and prints `sdlc: --persist skipped in --ci mode; fix: node scripts/init.mjs --persist --yes`. `--yes --ci` together is a usage error (exit 2).
  - Unknown flags exit 2 with the usage text on stderr.
  - `--dry-run` with `--persist` prints the block and the target file on stderr and writes nothing, exit 0.
  - `--remove` deletes only the block.
- **Skill in the same prompt.** After the PATH question, one more question asks whether to link the skill to `~/.claude/skills/sdlc` (default no, see R4). `--yes` answers both; `--ci` does neither.
- Re-running leaves one block.
- `scripts/init.mjs` stays the single implementation. `init-template.mjs` carries the change and every bind refreshes the copy.

**Rc-file safety procedure.** Every write to a startup file follows these steps in order:

1. Resolve the target with `realpath`. If the profile is a symlink, the resolved file is written and the link is never replaced.
2. Read the file. Both markers must be present, in order (start before end), or the file is treated as having no block. If exactly one marker is found, or the end marker comes before the start marker, refuse with exit 1 and change nothing: `sdlc: <file> has an unpaired sdlc marker; fix: remove the lines between the markers by hand, then re-run`.
3. Take a lock by creating the directory `<dir>/.sdlc-persist.lock` with `mkdir`. If it already exists, exit 1 with `sdlc: another --persist is running; fix: wait, or remove <dir>/.sdlc-persist.lock if no run is active`. Remove the lock on exit.
4. One-time backup: before the first change, if `<resolved file>.sdlc.bak` does not exist, copy the original there. An existing backup is never overwritten.
5. Write the new content to a temp file in the same directory, copy the original file mode onto it, flush it, then `rename` it over the resolved target. The rename is atomic.

**Why init.mjs alone does not set PATH.** `scripts/init.mjs` runs as a child process of your shell, and a child process cannot change its parent's environment. It can only print shell code, which is its default output. The shell has to evaluate that output (`eval "$(node scripts/init.mjs)"`) or source a file that does (`. scripts/init.sh`) for PATH to change in that terminal, and `--persist` writes a block so that new terminals do it at startup.

### R3. Sourceable `scripts/init.sh`

A bind commits `scripts/init.sh` beside `scripts/init.mjs`: a POSIX sh file of at most 30 lines. When sourced, it runs `node scripts/init.mjs "$@"` and evaluates its output, so `. scripts/init.sh` is the whole per-terminal step. It carries a marker line like `init.mjs` does, holds no sdlc code, and is refreshed by every bind.

- **Sourced or executed.** Detection uses `(return 0 2>/dev/null) && __sdlc_sourced=1`, with `BASH_SOURCE` and `ZSH_EVAL_CONTEXT` as fallbacks. `$0` is not used, because it is unreliable under zsh and dash.
- **Executed** (not sourced): with `--help` it prints help on stdout and exits 0. Otherwise it prints exactly this line on stderr and exits 1, changing nothing:

  `sdlc: init.sh must be sourced; fix: . scripts/init.sh`
- **No change to the caller's shell state.** It does not alter `set` options or positional parameters. It passes `"$@"` straight to `node` (no `set --`), reads variables only with defaults (`${VAR:-}`) so `set -u` cannot trip, and never calls `exit` in the sourced case: every failure is a `return` with a non-zero status. Its own variables are named `__sdlc_*` and are unset before it returns.
- On success it runs `hash -r` where available so the new PATH is used at once.
- On failure of `init.mjs` (bundle missing, `--offline` with nothing cached), it prints the `sdlc:` line on stderr, leaves PATH unchanged and returns non-zero.

### R4. Managed skill install

`sdlc skill install [--dir <path>]... [--tool claude|cline] [--force]` links `<dir>/SKILL.md` to the SKILL.md of the repository's bound bundle. `--tool claude` means `~/.claude/skills/sdlc`, `--tool cline` means `~/.cline/skills/sdlc`, and `--dir` accepts any directory, including a repository-local one (warned as machine-specific and not to be committed).

- **Remembered directories.** The chosen directories are stored in `<home>/config.json`, which is the single source of truth for them (see open questions). `sdlc use`, `sdlc bind` and `sdlc bundle install` re-link every remembered directory, so the link follows the bundle. `sdlc config` shows the remembered directories.
- **Replacing.** A symlink is replaced. A regular file is refused unless `--force` is given; with `--force` it is backed up to `<dir>/SKILL.md.sdlc.bak` and replaced. Re-running with a current link reports `unchanged`; replacing a link into a pre-bundle checkout reports `replaced`.
- **`skill status` states** (one `skill:<dir>` check each, in the shared schema): `current`, `stale` (links into another bundle or a source checkout), `copy` (a regular file) or `missing` (the directory or file is absent). Exact messages:
  - stale: `sdlc: <dir>/SKILL.md links into <target>, not the bound bundle; fix: sdlc skill install --dir <dir>`
  - copy: `sdlc: <dir>/SKILL.md is a regular file, not a link; fix: sdlc skill install --dir <dir> --force`
  - missing: `sdlc: skill directory <dir> is missing; fix: sdlc skill install --dir <dir>`
- A remembered directory that has since been deleted is reported `missing` and does not make `sdlc use` fail.

### R5. `sdlc doctor`

Existing lines stay. New lines, each `ok`, `warn` or `fail`:

- `path`: `sdlc` resolves to `<home>/bin/sdlc`. Fix: `. scripts/init.sh` or `node scripts/init.mjs --persist --yes`.
- `skill:<dir>` (one per remembered directory): current. Fix: `sdlc skill install --dir <dir>`.
- `launch`: `~/.claude/agents` is not a link into a source checkout. Fix: names the command that re-links it.

`doctor` exits 1 if any line is `fail`, otherwise 0. It accepts `--json` with the shared schema.

### R6. Documentation

- **Which section do I need?** A short list directly under the README title, before the first H2, with three entries: teammate of a bound repository (Quick start), bind a new repository (Installation and `sdlc bind`), develop sdlc itself (`scripts/install.mjs`).
- **Quick start.** `README.md` has `## Quick start` as its first H2, before "The installed model". Budget: at most 40 lines from `## Quick start` to the next H2, fences, blanks and expected-output blocks included. It contains prerequisites with check commands, the commands below, and a link per problem to a Recovery anchor. Daily commands are not in Quick start; they stay in Reference (decided: they would not fit the budget).
- **Prerequisites.** Linux, or WSL with bash or zsh. Node: the version range of the bound bundle (`sdlc.node` in the binding; the reviewer reports `>=22` and exit 16 otherwise, to be verified before quoting). Also git and claude. Check with `node -v`, `git --version`, `claude --version`.
- **Commands.** `. scripts/init.sh` works only inside a bound repository, since bind is what commits it.

  ```bash
  git clone <repo> && cd <repo>
  . scripts/init.sh                          # this terminal: sdlc on PATH
  node scripts/init.mjs --persist --yes      # once per machine: sdlc on PATH in every terminal
  sdlc skill install --tool claude           # once per machine: skill follows the bound bundle
  sdlc doctor                                # all lines ok?
  sdlc launch --dry-run                      # look first
  sdlc launch                                # start the orchestrator
  ```

- **Expected output** (abbreviated, shape only; exact text is pinned by tests):

  ```text
  $ sdlc doctor
  ok    path      sdlc resolves to <home>/bin/sdlc
  ok    skill:…   <dir>/SKILL.md is current
  ok    launch    ~/.claude/agents is not a link into a checkout
  $ sdlc launch --dry-run
  node <home>/<id>/scripts/launch.mjs --dry-run
  …
  ```

- **Anchors.** Every problem a CLI prints has a short heading with a stable slug, recorded here: `which-sdlc-not-found` (symptom: `which sdlc: not found`), `no-binding` (the R1 line), `init-sh-must-be-sourced` (the R3 line), `skill-stale`, `skill-copy`, `skill-missing` (the R4 lines), `unpaired-marker` (R2). The Recovery messages table quotes the exact text and links each row to its heading.
- **Structure.** Existing H2 sections keep their names and wording so anchors survive. A short task index (Install, Bind, Launch, Migrate, Recovery) and the subsection "Why init.mjs alone does not set PATH" (under Reference) are added. No wrapper "Reference" heading is added: it would misfile explanations and how-to under one heading, and the existing H2s already carry the anchors.
- **Help.** `sdlc --help` lists `launch` and `skill`; every `--help` output names its README section.
- `SKILL.md` section 7 and the Recovery messages table are updated to the new commands.
- The init and bootstrap sections link to the "Why init.mjs alone does not set PATH" subsection.

## Scope limits

- No change to what `launch.mjs` does after it starts, to agent definitions, schemas of work items or the dispatch process.
- `sdlc launch` adds no option of its own beyond `--repository`, which `launch.mjs` already has.
- No file outside the marked block of the chosen startup file (plus its one-time `.sdlc.bak` backup and the lock directory during a run) is written. No global PATH, no `/usr/local/bin` link, no sudo.
- `eval "$(node scripts/init.mjs)"` and `node <id>/scripts/launch.mjs` keep working.
- Windows shells are out of scope; WSL bash and zsh are in.

## Proposed test cases

Each carries an `SDLC-TEST-CASE` marker. Install tests use temporary `SDLC_HOME` and `HOME` and a stub `claude`, as `tests/launch-bundle.test.ts` does. Signal and TTY tests run under a pseudo-terminal.

**`sdlc launch`**
1. In a bound repository, `sdlc launch --dry-run` prints the same command as `node <id>/scripts/launch.mjs --dry-run` and writes nothing.
2. With two installed bundles and a binding to the older one, `sdlc launch` runs the older bundle's launcher (the stub `claude` receives the older suffixed `--agent`).
3. Options and `--` arguments reach `launch.mjs` and `claude` unchanged (`--implementers 2 -- --model x`).
4. Signal forwarding: SIGINT, SIGTERM, SIGHUP and SIGQUIT sent to `sdlc launch` each reach the stub `claude`, and `sdlc launch` dies by that signal so the parent shell reports 130 for SIGINT and 143 for SIGTERM.
5. Standard streams are inherited: under a pseudo-terminal the stub `claude` sees `test -t 0` and `test -t 1` true, and bytes written to stdin reach it.
6. A child exit status passes through (a stub launcher exiting 7 makes `sdlc launch` exit 7), and a stale entry lock returns the launcher's own message and status verbatim.
7. `--repository <path>` from another directory launches that repository; given twice it exits 2.
8. In a directory with no binding it exits 3 with exactly `sdlc: no sdlc binding for <path>; fix: sdlc bind` on stderr, and the stub launcher is not invoked.
9. `sdlc launch --help` exits 0 and lists every launch option and the `sdlc config` pointer; `sdlc --help` lists `launch`.

**`init.mjs --persist`**
10. On a temp `HOME` with an empty `.bashrc`, `node scripts/init.mjs --persist --yes --shell bash` appends exactly one marked block; a second run leaves the file byte-identical.
11. `bash -ic 'command -v sdlc'` after `--persist` resolves to `<home>/bin/sdlc` (`-i` so `.bashrc` is read); with a non-default `SDLC_HOME` the block honors it.
12. `--persist --remove` removes only the block and keeps surrounding lines; with no block it exits 0 and changes nothing.
13. Without `--yes` and with no tty, the question is printed, nothing is written and the exit code is 4; a `y` piped on stdin is ignored.
14. At the prompt, `n` and EOF write nothing and exit 4; `y` writes the block.
15. `--ci` never prompts and never writes; `--persist --ci` exits 0 with the exact skip line on stderr; `--yes --ci` exits 2 with usage on stderr; an unknown flag exits 2 with usage on stderr.
16. `--persist --dry-run` prints the block and the target file on stderr, writes nothing and exits 0.
17. `--shell` defaults from the basename of `$SHELL` (zsh selects `.zshrc`; an unknown shell selects `.profile`); the detected shell and file are printed on stderr; `--profile <file>` overrides.
18. A profile that is a symlink is written through: the resolved file changes and the link is still a symlink to the same target.
19. An unwritable profile fails with exit 1 and one `sdlc:` line with a fix; the file is untouched and no temp file is left in its directory.
20. A profile with only a start marker, only an end marker, or the end before the start refuses with exit 1 and the unpaired-marker line; nothing changes.
21. The first change creates `<resolved file>.sdlc.bak` holding the original; a later change does not overwrite it.
22. The file mode is preserved across the atomic rename (a file with mode 0600 stays 0600).
23. Eight concurrent `--persist` runs leave exactly one block and no temp files; while `<dir>/.sdlc-persist.lock` exists, a run exits 1 with the lock fix line.
24. `--persist` writes nothing to stdout (so `eval` of it is harmless); `--print-id` and `--help` are unchanged.

**`scripts/init.sh`**
25. Sourced under bash, zsh, dash and `sh`, `. scripts/init.sh` makes `command -v sdlc` resolve to `<home>/bin/sdlc`, with `<home>/bin` on PATH once.
26. Sourced twice, PATH holds `<home>/bin` once.
27. Executed (`./scripts/init.sh`) it prints exactly `sdlc: init.sh must be sourced; fix: . scripts/init.sh` on stderr, exits 1 and changes nothing; `./scripts/init.sh --help` prints help on stdout and exits 0; sourced with an unknown flag, it prints usage on stderr and returns 2.
28. Sourced with `set -e`, `set -u` and positional parameters set (`set -- a b`), the caller's `$-` and `"$@"` are unchanged and the shell keeps running.
29. When `init.mjs` fails (bundle missing, `--offline` with nothing cached), sourcing prints the `sdlc:` line on stderr, returns non-zero, leaves PATH unchanged and does not exit the caller's shell.
30. Options pass through (`. scripts/init.sh --offline --ci` reaches `init.mjs`), and no `__sdlc_*` variable remains after sourcing.
31. `shellcheck -s sh scripts/init.sh` passes, and the file is at most 30 lines and carries the marker line.
32. The default stdout of `init.mjs` (no `--persist`) is only eval-able shell code: it passes `sh -n` and contains nothing else.
33. A bind writes `init.sh` with the marker; a re-bind refreshes it; a file without the marker is never replaced (exit 1 with the fix line); `sdlc doctor` reports its absence.

**`sdlc skill`**
34. `skill install --dir D` creates `D/SKILL.md` as a symlink to the bound bundle's SKILL.md and records D in `<home>/config.json`; re-running reports `unchanged`.
35. A link into a pre-bundle source checkout is replaced and reported `replaced`.
36. A regular file is refused with exit 1 and a message naming `--force`; with `--force` it is backed up to `SKILL.md.sdlc.bak` and replaced.
37. `skill status` prints the three exact messages from R4 (stale, copy, missing) for prepared directories.
38. `skill install` with stdin closed (`<&-`) completes without error or hang.
39. After `sdlc use <other-id>`, or a re-bind to a newer bundle, every remembered directory links to the new bundle.
40. `skill status --json` reports `current`, `stale`, `copy` and `missing` for four prepared directories and validates against the shared checks schema.
41. `--tool claude` and `--tool cline` resolve to the documented directories; a repository-relative `--dir` is allowed and the command warns that the link is machine-specific and should not be committed.
42. A remembered directory that has been deleted is reported `missing` and `sdlc use` still exits 0.

**`sdlc doctor`**
43. The `path`, `skill:<dir>` and `launch` lines are `ok` on a healthy installation; each names its fix when `sdlc` is not first on PATH, a skill link is stale, or `~/.claude/agents` links into a checkout; `doctor` exits 1 when any line is `fail` and 0 otherwise.
44. `doctor --json` and `skill status --json` both validate against the shared checks schema, and the default `doctor` output has the shape shown in the README expected-output block.

**Documentation**
45. `README.md` has a `## Quick start` heading before "The installed model", and the section is at most 40 lines from that heading to the next H2, fences and blanks included.
46. Every `sdlc` invocation in README and SKILL.md section 7 (including the `node scripts/init.mjs` and `. scripts/init.sh` forms) names a command or flag that the matching `--help` accepts (a docs-drift test).
47. Every relative link and anchor in README and SKILL.md resolves, the slugs listed in R6 exist, and the Recovery table names `sdlc launch`, `init.sh` and `skill install`.
48. Each Recovery problem heading, including `which sdlc: not found`, has its slug, and its quoted message is byte-identical to the string the code prints.
49. The expected-output blocks in Quick start have the same shape as the real output of `sdlc doctor` and `sdlc launch --dry-run` (line fields and prefixes; exact text not compared).
50. Quick-start end-to-end: the fenced block is extracted from README; only `--sdlc <local>` and `--yes` are injected into the `init` lines; with a temp `HOME` and a stub `claude` it ends with `sdlc launch --dry-run` exiting 0.

## Recommended plan: requirements, acceptance criteria and task breakdown

This is a recommendation for the planner, not a binding plan. The shape is one work item with one test strategy that covers everything, several implementation tasks each followed by its own review task, and a final validation task. Recent work items mostly have exactly three tasks (test-strategy, implementation, review), so before planning, confirm that the planner, implementer and reviewer agents take several implementation and review tasks in order. If they do not, file the groups below as separate work items with the same `dependsOn` order.

### Requirements and acceptance criteria

IDs are stable; each acceptance criterion (AC) is checkable and names the proposed tests (numbers from "Proposed test cases") that prove it. Every test 1 to 50 appears exactly once.

| ID | Requirement | Acceptance criterion | Tests |
|---|---|---|---|
| C1 | Error shape `sdlc: <what failed>; fix: <command>` | every failure line in the work item matches the shape and its fix text is asserted | via 8, 20, 23, 27, 29, 36 |
| C2 | Status to stdout; prompts, notes and errors to stderr | no status text on stderr, no prompt or error on stdout | via 9, 16, 24 |
| C3 | One JSON checks schema for `doctor` and `skill status` | both outputs validate against one new schema | via 40, 44 |
| C4 | Exit-code table 0 to 4 | each code is produced by the case the table names | via 8, 13, 15, 43 |
| C5 | Inherited stdio and signal forwarding with re-raise | a child sees the TTY; the parent shell sees 130 and 143 | via 4, 5, 6 |
| R1.1 | `sdlc launch` runs the bound bundle's launcher with every argument unchanged | dry-run output equals the launcher's; an older bound bundle is chosen; `--` arguments arrive | 1, 2, 3 |
| R1.2 | Signals, TTY and exit status pass through | tests 4 to 6 pass under a pseudo-terminal | 4, 5, 6 |
| R1.3 | `--repository` consumed and forwarded once | launches the named repository; twice exits 2 | 7 |
| R1.4 | No binding exits 3 with the fixed line | exact line on stderr and the launcher not invoked | 8 |
| R1.5 | `launch` is documented in `--help` | `launch --help` exits 0 and lists every option; `sdlc --help` lists `launch` | 9 |
| R2.1 | `--persist` writes one idempotent marked block; `--remove` deletes only it | one block after two runs; a new interactive bash finds `sdlc`; surrounding lines kept | 10, 11, 12 |
| R2.2 | Prompt and flag semantics | `/dev/tty` only; exit 4 on `n`, EOF or no tty; `--ci` and `--yes` rules; `--dry-run` writes nothing | 13, 14, 15, 16 |
| R2.3 | Shell and profile choice | `$SHELL` basename default, printed on stderr, `--profile` overrides | 17 |
| R2.4 | Rc-file safety procedure | symlink kept, unwritable file untouched, unpaired markers refused, one backup, mode kept, concurrent runs safe | 18, 19, 20, 21, 22, 23 |
| R2.5 | `init.mjs` default stdout stays eval-able only | passes `sh -n`; `--persist` writes nothing to stdout | 24, 32 |
| R3.1 | Sourced `init.sh` puts `sdlc` on PATH once | works under bash, zsh, dash and sh; twice is idempotent; options pass through | 25, 26, 30 |
| R3.2 | Executed `init.sh` refuses | fixed line, exit 1, nothing changed; `--help` exits 0; unknown flag returns 2 | 27 |
| R3.3 | Caller's shell state is preserved | `$-` and `"$@"` unchanged under `set -e`/`set -u`; passes `shellcheck -s sh`; at most 30 lines | 28, 31 |
| R3.4 | Failure does not kill the caller's shell | `sdlc:` line, non-zero return, PATH unchanged | 29 |
| R3.5 | Bind commits, refreshes and protects `init.sh` | marker written; re-bind refreshes; unmarked file never replaced; `doctor` reports absence | 33 |
| R4.1 | `skill install` links and remembers directories | symlink to the bound bundle's SKILL.md; recorded in `<home>/config.json`; `--tool` paths and repo-local warning | 34, 41 |
| R4.2 | Replacement rules | symlink replaced; regular file refused without `--force`, backed up with it; no hang with stdin closed | 35, 36, 38 |
| R4.3 | `skill status` states | stale, copy and missing use the exact messages; `--json` validates; a deleted directory is `missing` | 37, 40, 42 |
| R4.4 | Links follow the bundle | after `use` or re-bind every remembered directory points at the new bundle | 39 |
| R5.1 | `doctor` gains `path`, `skill:<dir>`, `launch` lines | `ok` when healthy, fix named otherwise; exit 1 on any `fail` | 43 |
| R5.2 | `doctor --json` and README output shape | validates against the shared schema; matches the documented shape | 44 |
| R6.1 | Quick start | first H2, at most 40 lines; shown output has the real output's shape; the extracted block runs end to end | 45, 49, 50 |
| R6.2 | Docs match the CLI | every invocation, link, anchor and quoted message is real and byte-identical | 46, 47, 48 |

Gap to close in planning: C1, C2 and C4 are proven only through other tests. The strategy task should decide whether to add one table-driven test per convention (for example, every documented exit code is produced once), which would take the count above 50.

### Task breakdown

`ownedPaths` are proposals from the layout I saw (`src/cli/commands/`, `tests/`, `schemas/`, `scripts/`, `README.md`, `SKILL.md`); the planner fixes the real ones. A scope request (SKILL.md "Scope requests: widening ownedPaths") covers a missed file.

| # | Task | Requirements | Tests | Proposed ownedPaths | Depends on |
|---|---|---|---|---|---|
| T0 | Test strategy for the whole work item: test list with trace markers, fixtures (temporary `SDLC_HOME`/`HOME`, stub `claude`, pseudo-terminal helper, shell-matrix runner), the checks schema, decisions on the convention gap | all | all 50 | the work item's `steps/` and `strategy-review/`, `tests/support/` | none |
| T1 | Implement conventions and `sdlc launch` | C1 to C5, R1.1 to R1.5 | 1 to 9 | `src/cli/commands/launch.command.ts`, shared helper files under `src/cli/`, `schemas/cli-checks/`, `tests/launch-command.test.ts` | T0 |
| T2 | Review T1 | as T1 | 1 to 9 | none (findings only) | T1 |
| T3 | Implement `sdlc skill` and the re-link hooks | R4.1 to R4.4 | 34 to 42 | `src/cli/commands/skill.command.ts`, `use.command.ts`, `bind.command.ts`, `src/cli/commands/bundle/`, `src/cli/commands/config/`, `tests/skill-*.test.ts` | T2 (needs the conventions and schema) |
| T4 | Review T3 | as T3 | 34 to 42 | none | T3 |
| T5 | Implement `--persist` in the init template | R2.1 to R2.5 | 10 to 24, 32 | `scripts/init-template.mjs`, `tests/install/init-persist*.test.ts` | T2 |
| T6 | Review T5, with the rc-file safety steps checked line by line | as T5 | 10 to 24, 32 | none | T5 |
| T7 | Implement `init.sh` and the bind step that commits it | R3.1 to R3.5 | 25 to 31, 33 | `scripts/init-sh-template.sh`, `scripts/install.mjs` bind step, `src/cli/commands/bind.command.ts` (shared with T3), `tests/install/init-sh*.test.ts` | T4 and T6 (shared `bind.command.ts`; same init template and bundle build) |
| T8 | Review T7 | as T7 | 25 to 31, 33 | none | T7 |
| T9 | Implement the `doctor` lines and `--json` | R5.1, R5.2 | 43, 44 | `src/cli/commands/doctor.command.ts`, `tests/doctor-*.test.ts` | T4, T6, T8 |
| T10 | Review T9 | as T9 | 43, 44 | none | T9 |
| T11 | Implement documentation: Quick start, task index, Recovery anchors, the PATH explanation, SKILL.md section 7, `--help` section names, drift tests | R6.1, R6.2 | 45 to 50 | `README.md`, `SKILL.md`, `tests/docs-*.test.ts`, the `--help` text files of the new commands | T10 |
| T12 | Review T11 | as T11 | 45 to 50 | none | T11 |
| T13 | Final validation: full test suite under load, the trace gate (every test has its marker and every requirement a passing test), test 50 end to end, a real `sdlc launch --dry-run` on a bound repository, and a read of `sdlc doctor` on a machine with the stale skill links described above | all | all 50 | none | T12 |

Notes on the order:
- T3 and T5 are independent after T2 and could run in parallel if the dispatcher allows; T7 and T3 both touch `bind.command.ts`, so T7 waits for T4.
- T1 lands the shared conventions first because T3, T5, T7 and T9 all use the exit codes, the error shape and the schema.
- The riskiest tasks are T5 (writes the user's shell startup file) and T7 (runs inside the user's shell). Their reviews are the ones to read closely.
- Stop-point: if the review of T5 or T7 stalls, merge T1 to T4 and file the rest as a follow-up work item. That is why the order puts the cheap, high-value `sdlc launch` first.

### Working agreement for the agents: task by task, one commit per task

SKILL.md already sets the per-task loop (select one task by its dependencies, change only its owned paths, stage exact owned paths, run the declared checks after the last edit, inspect the commit and worktree before selecting the next task, and use the declared commit subject when task governance gives one). This work item is large, so the planner should state the following in every implementation and review task, in its `intent` and `governance`, instead of leaving it to the general rule:

1. **One task at a time.** Select the first task whose dependencies are complete. Do not read ahead into, edit files for, or start tests of a later task. If a later task's file needs a change now, ask for a scope request and do not widen the current task silently.
2. **One commit per implementation task, at the end of the task.** A task's commit holds its production change, its tests with their `SDLC-TEST-CASE` markers, and the task record update, and nothing else. A task that is too large for one reviewable commit is split by the planner, not committed in pieces by the implementer. A review task commits only its review record.
3. **Declared commit subject.** The planner puts the exact subject in each task's governance, in the form `<ID>: <type>(<area>): <summary> [T<n>]`, for example `WI-0xyz: feat(launch): add sdlc launch [T1]`. This form is a proposal; use the repository's existing subject convention for implementation commits if it differs. The body names the requirement IDs the commit satisfies (for example `Satisfies: R1.1, R1.2, R1.3, C1, C5`) and the test numbers that now pass.
4. **Green before commit.** The task's own tests and the declared gates pass after the final edit, with every task before it still passing. A task never commits a failing test to be fixed by a later task. A test whose subject is built in a later task belongs to that later task.
5. **Verify the commit, then move on.** After committing: inspect the commit (`git show --stat`), confirm that every changed path is inside the task's `ownedPaths`, confirm a clean worktree, and only then select the next task. A review task reads that task's commit alone, so the commit must be reviewable in isolation.
6. **Rework is a new commit on the same task, not a squash.** Review findings are fixed in follow-up commits with the same `[T<n>]` tag and the finding's number in the subject, so the history shows what the review changed.
7. **Stop and report, do not improvise.** If a requirement cannot be met as written, a test is wrong, or two requirements conflict, the agent records it and asks (needs-user flag or amendment request) before continuing. It does not weaken a test or change a requirement to make a task pass.
8. **Stop-points.** After T4, T6, T8 and T12 the item can be merged as is if later tasks stall, because each of those commits leaves the work item's tests green. The planner should say so in the plan, and the final validation task (T13) should be the only task that needs every earlier one.

Checks the work item can make mechanical (candidates for the strategy task, not required by this request): a gate that rejects a commit whose changed paths fall outside its task's `ownedPaths`, one that requires a `[T<n>]` tag and a `Satisfies:` line in each implementation commit, and a trace report that lists, for each requirement ID above, the commit that satisfied it.

## Open questions for the owner

- Is `scripts/init.sh` wanted in addition to `init.mjs`, or in place of the `eval` form in the README only?
- Should `--persist` be offered by default during the first `init`, or only on request?
- Default skill location: `~/.claude/skills/sdlc` only, or ask which tools to link?
- Is `sdlc launch` the right name, or should it be `sdlc run`?
- Config home: this draft makes `<home>/config.json` the one source of truth for remembered skill directories, shown by `sdlc config`. Confirm, or name another file.
- Should repository-local `--dir` links be remembered in the user's home at all, since they are machine-specific and not committed?
- Confirm the node range to quote in Quick start: the binding's `sdlc.node` value and the exit code for an unsupported node.

## Review notes

CLI best-practices review:

1. Test 9 cannot pass as written -> accepted: now `bash -ic` (test 11) and the login-shell reason is stated.
2. Sourced-vs-executed detection via `$0` -> accepted: `(return 0 2>/dev/null)` with `BASH_SOURCE` and `ZSH_EVAL_CONTEXT` fallbacks; tests sourcing under sh, dash, zsh (test 25).
3. init.sh must not change shell state; `shellcheck -s sh`; replace the node-only lint -> accepted: tests 28, 31, 32.
4. Signal and exit forwarding -> accepted: stdio inherited, four signals forwarded and re-raised; test 4 asserts 130 and 143; test 5 checks TTY.
5. rc-file safety -> accepted: realpath, same-directory temp file and atomic rename, mode kept, one-time `.sdlc.bak`, both markers required in order, refusal on unpaired markers; tests 18, 20, 21, 22, 23.
6. Exit-code table and tests -> accepted: table in Conventions; unknown flag exits 2 with usage (test 15 for `init.mjs`, test 27 for `init.sh`); `--help` exits 0 on stdout (tests 9, 27); `doctor` exits 1 on any fail (test 43).
7. Flag semantics -> accepted: `--yes` vs `--ci` precedence, `--persist --ci` no-op with message, `--persist --dry-run`, prompt read from `/dev/tty` with EOF defined as exit 4; tests 13 to 16.
8. Two homes for config -> accepted: `<home>/config.json` is the single source; `sdlc config` shows the directories; raised as an open question.
9. Naming consistency -> accepted in part: `--json` on doctor and skill status with one schema; all status to stdout. Declined as a decision: `launch` vs `run` stays an open question for the owner, since it is a naming choice.
10. `--repository` defined twice -> accepted: consumed once, forwarded once, given twice exits 2; test 7.
11. `--shell` from `$SHELL` basename, detected value on stderr -> accepted; test 17.
12. Error format with fix text -> accepted: shape fixed in Conventions; tests assert the fix text.
13. Missing tests -> accepted: concurrent `--persist` (23), `set -e`/`set -u` after sourcing (28), SIGTERM and status propagation (4, 6), skill install with stdin closed (38), `--help` and unknown-flag output of init.sh (27). Unknown-flag output of init.sh is covered by test 27.

README/docs review:

1. Audience gap -> accepted: "Which section do I need?" list before the first H2.
2. Quick-start contract ambiguous; daily commands -> accepted: 40-line budget defined from `## Quick start` to the next H2 including fences; daily commands dropped from Quick start, so they do not count against the budget.
3. Copy-paste inconsistency -> accepted: `node scripts/init.mjs --persist --yes`; without `--yes` nothing is written.
4. No expected output -> accepted: abbreviated shape blocks; test 49 checks shape, test 44 checks the doctor shape.
5. Prerequisites -> accepted: binding's node range, check commands, Linux or WSL bash/zsh, `. scripts/init.sh` only in a bound repository. The exit code 16 is the reviewer's figure, flagged for verification before quoting.
6. PATH explanation needs text -> accepted: exact subsection name and three sentences; init and bootstrap sections link to it.
7. Troubleshooting links -> accepted: per-problem slugs in R6, exact strings in R1 to R4, `which sdlc: not found` row added.
8. Reference wrapper -> partly declined: the existing H2s keep their names and wording, and the task index and explanation subsection are added as the reviewer asks. The optional "Reference" heading over command, schema and recovery sections is declined, because it would still group sections under a new heading and risk moving anchors for no gain.
9. Fragile anchors -> accepted: short headings and recorded slugs; test 47 checks them.
10. Drift test scope -> accepted: test 46 covers every invocation in README and SKILL.md section 7, including the `scripts/init.mjs` and `. scripts/init.sh` forms.
11. Test 31 cannot run the README verbatim -> accepted: test 50 extracts the fenced block and injects only `--sdlc <local>` and `--yes`, with a temp `HOME`.
