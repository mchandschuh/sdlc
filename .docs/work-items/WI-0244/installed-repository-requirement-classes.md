# Requirement classes for sdlc in installed repositories (WI-0244)

This document divides what a user needs from sdlc in a repository other than the sdlc repository (called the
target repository below) into seven requirement classes. Each class has one request draft, so that one planner
can concentrate on one class. It defines no test cases and records no test results: nothing described here was
run against a target repository.

## How to read this document

- Master commit read: `79e219a27b63776c1ea3fec33a631af0587bc2d6` (called the recorded commit). Every cited sdlc
  source, document, line number and section name is at that commit: `git show 79e219a27:<path>`. Paths such as
  `.sdlc/binding.json` or `.sdlc/scripts/` name files of a target repository.
- "Open" means a work item that was not complete at the recorded commit. Withdrawn and abandoned work items (for
  example WI-0215, WI-0219 to WI-0223 and WI-0257) are not open, and no class leaves tests to them.
- "Source reading" marks a statement about behavior that follows from reading the code and was not run. The
  class tests are there to confirm or disprove it.
- Each use case has a kind: normal, gotcha, error (installation or runtime error), misuse or convenience. The
  expected result is what the user should see. Where the recorded commit is known to differ, the class says so.
- The use cases are the minimum a class work item tests, not the limit.
- "Queued draft" names a request draft in the approval queue that was not filed when it was read on 2026-12-28.
  It is not a work item, so no class leaves tests to it.

## Why this division

The request names six goals. A division by goal would put the same command in several classes, so the classes
follow instead what the user is doing, which also separates the code a planner has to read: setting a repository
up once (`installation`), choosing which version runs (`version-binding`), running agents (`launch`),
configuring (`configuration`), daily Git and work-item use (`records-and-hooks`), having several repositories
(`multiple-repositories`) and changing what is installed (`upgrade-and-recovery`).

| Class | Name | Request draft |
| --- | --- | --- |
| C1 | Installation and first setup | `WI-0244-implementer-installation` |
| C2 | Version binding and command resolution | `WI-0244-implementer-version-binding` |
| C3 | Launching and running the orchestrator | `WI-0244-implementer-launch` |
| C4 | Per-repository orchestrator configuration | `WI-0244-implementer-configuration` |
| C5 | Work-item commands, Git hooks and releases | `WI-0244-implementer-records-and-hooks` |
| C6 | Several repositories at different versions | `WI-0244-implementer-multiple-repositories` |
| C7 | Upgrade, rebind, removal and recovery | `WI-0244-implementer-upgrade-and-recovery` |

## Goals and classes

| Goal of the request | Primary class | Also tested in |
| --- | --- | --- |
| (a) `scripts/install.mjs` run inside the target repository gives it what it needs for agentic sdlc work | C1 | C5, C7 |
| (b) the target repository is bound to a specific sdlc version | C2 | C1, C6, C7 |
| (c) `scripts/launch.mjs` run from the target repository launches everything properly | C3 | C2 |
| (d) a dedicated `sdlc-orchestrator.json` for repository-specific counts, caps and settings | C4 | C3 |
| (e) several repositories on one machine at different versions, without schema, CLI or validation drift | C6 | C2, C7 |
| (f) a seamless experience without gotchas, installation errors or convenience issues | C1 to C7 | every class has such use cases |

## Where the request differs from the behavior and the adopted design

The adopted design is `.docs/release-methodology.md` (WI-0159), section "Versions and installation": one
installation of each version per machine (a bundle in the sdlc home, `$SDLC_HOME` or `~/.sdlc`) and one binding
per repository.

- Goal (a), local copies of the scripts. The request expects the target repository to hold local copies of the
  sdlc scripts it requires, `scripts/launch.mjs` among them. It does not. A bind commits `.sdlc/binding.json`,
  `scripts/init.mjs` and `scripts/init.sh` (`src/core/repository-bind.ts`); the scripts stay in the bundle. The
  layout of WI-0169 (the version pin `.sdlc/version.json` and copies of the one entry script
  `scripts/repository-entry.mjs` under `.sdlc/scripts/`, which run the scripts of an sdlc checkout) remains only
  as the legacy `install.mjs --link-source` path, and it copies none of the scripts that do the work.
- Goal (a), where the installer comes from. A target repository has no sdlc `scripts/install.mjs` of its own.
  The first setup runs the installer of an sdlc checkout with the target repository as the working directory.
  The one exception is the teammate script that `sdlc bootstrap` writes, by default at `scripts/install.mjs`
  (README.md, "Setup for a teammate").
- Goal (b). The binding pins a bundle id and hash and is committed only on `main` or `master`. No command
  installs a version by its number (WI-0354 is open for that).
- Goal (c). `scripts/launch.mjs` is not copied into the target repository. `sdlc launch` runs the
  `scripts/launch.mjs` of the bound bundle (`src/core/bundle-launch.ts`).
- Goal (d). `.claude/sdlc-orchestrator.json`, which WI-0149 added, is no longer read (SKILL.md, "Orchestrator
  configuration"; WI-0283). The committed per-repository file is `.sdlc/config.json`, and it takes team policy
  keys only: `caps`, `urgentCaps`, `gateConcurrency`, `planner`, `advisor` and `commitTrailer` are refused
  there and can be set per repository only in an uncommitted per-user file. So repository-specific counts and
  caps cannot be shared with a team. The queued draft
  `sdlc-claude-entry-committed-config-accepts-every-key` asks to change that.
- Goal (e). Installed bundles of several versions coexist, but some machine-wide files are shared by all of
  them: the home `config.json`, `current.json`, the registry, the user's skill link and the shim
  `<home>/bin/sdlc.mjs`. Source reading: every install from a checkout or with `--from-bundle`, which each run
  of a repository's init script ends with, replaces the shim and `<home>/bin/init.mjs` with that bundle's copy,
  without comparing versions, also when that bundle is older (`scripts/install.mjs` `placeFile`, lines 1127 to
  1130 and 1234 to 1236; `scripts/init-template.mjs` line 867).
- Goal (f). The known gaps are listed per class under "Where the recorded commit is known to differ".

## C1 Installation and first setup

**Name:** `installation`. **Goals:** (a), (b), (f).

**Covers:** everything from a machine and a repository without sdlc to a set-up repository: prerequisites, the
first `install.mjs` run with and without `--bind`, what it writes, its refusals, a teammate's clone
(`scripts/init.mjs`, `. scripts/init.sh`, the `sdlc bootstrap` script, offline and archive installs), putting
`sdlc` on `PATH`, and linking the skill.

**Leaves to other classes:** which bundle a later command runs (C2); launching and agents (C3); configuration
values (C4); what the hooks check at commit and push (C5); a second repository or version (C6); changing or
removing what is installed (C7).

**Behavior at the recorded commit:**

- `scripts/install.mjs` run from a checkout builds a bundle from that checkout's `HEAD` (`checkoutSource`;
  `scripts/build-bundle.mjs` runs `yarn install` and `yarn build`), installs it into the sdlc home, places the
  shim, installs Git hooks, adds `.claude/.scratch/` to `info/exclude`, registers the repository and, with
  `--bind`, commits the binding and the init scripts (`runBundleInstall`; WI-0279, WI-0280, WI-0287, WI-0299).
- A bind is refused in the sdlc repository, on a detached `HEAD` or another branch than `main` or `master`,
  without a commit, with uncommitted changes to the files it writes, and over a `scripts/init.mjs` or
  `scripts/init.sh` that is not sdlc's (`checkBindRepository`).
- Hooks are a managed block, placed before the last `exit 0` line or else appended (`withManagedBlock`). A
  hooks directory with tracked files gets no hooks and one warning (`installShimHooks`).
- A teammate runs `scripts/init.mjs` (WI-0299, WI-0331) or the `sdlc bootstrap` script (WI-0288); both install
  the pinned bundle and end with a documented exit code (README.md, "Recovery messages"). A packed bundle
  installs without a checkout (WI-0355).
- README.md "Quick start" gives seven commands for a bound repository and names Linux or WSL, Node.js, git and
  claude as prerequisites (line 14).
- Existing automated tests: `tests/install/WI-0287*.test.ts`, `WI-0288`, `WI-0290*`, `WI-0299*`, `WI-0331*`,
  `WI-0355`.

**Where the recorded commit is known to differ (source reading):**

- INS-04: the prerequisites of the quick start do not name `yarn`, which a build from source needs.
- INS-06: a repository with its own `scripts/init.sh` or `scripts/init.mjs` cannot be bound without moving it.
- INS-07: with a tracked hooks directory the installer installs no hook, and `sdlc doctor` and the launch
  require the managed block.
- INS-08: the managed block is appended when the hook has no `exit 0` line, so it does not run after an `exec`,
  and shell text is added to a hook written in another language.
- INS-14: the `hooks` fix line of `sdlc doctor` says "run scripts/install.mjs in the repository", a file that
  a target repository has only when `sdlc bootstrap` wrote it there (`src/core/doctor.ts`, `checkHooks`).

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0338 (active): Resolve the primary branch in one place, with a primaryBranch setting
- WI-0353 (planned): Set the primary branch at bind and install
- WI-0354 (planned): Add sdlc install: set up a repository with one command, from a version tag, --latest or --latest-tag
- WI-0367 (active): Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0344, WI-0364, WI-0365, WI-0366, WI-0385, WI-0386.

**Left to open work items** (the class does not repeat their tests):

- WI-0344: installing from a packed archive into an empty home without a checkout, binding a fresh repository with it and proving its hooks.
- WI-0353: naming the primary branch at bind and install.
- WI-0354: the `sdlc install` command.
- WI-0367: binding to an sdlc checkout.
- WI-0338: refusing a bind on a branch other than the primary branch or on a detached `HEAD`.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| INS-01 | normal | Empty sdlc home, a built sdlc checkout, a target repository with a commit on `main` or `master` | Run `node <checkout>/scripts/install.mjs --bind` in the target repository | Bundle, shim, hooks and registry entry exist, one commit adds the binding and the init scripts, and the output names each step and the next command |
| INS-02 | convenience | State after INS-01, a new terminal | Follow only what the previous output and README.md say until `sdlc doctor` passes | Every check is `ok`, new terminals find `sdlc` after the persist step, and no undocumented step was needed |
| INS-03 | normal | A clone of the bound repository on a machine without sdlc or an sdlc checkout, the bound commit or an archive reachable | Run the seven commands of the quick start | Every command succeeds, and the last one starts the orchestrator |
| INS-04 | error | As INS-03, without `yarn`, and the bundle must be built from source | Run `. scripts/init.sh` and the init script | One message names `yarn` as missing and how to get it, and nothing is half installed |
| INS-05 | error | A Node.js older than the binding's `sdlc.node` | Run the init script | Exit 16 with one line that names the running version, the required range and the fix |
| INS-06 | gotcha | A target repository that already has its own `scripts/init.sh` | Run `install.mjs --bind` | The user's script is unchanged, and the message offers a way to bind that does not require renaming it, or clearly says why it must move |
| INS-07 | gotcha | A repository whose hooks are tracked files (husky or `core.hooksPath`) | Run `install.mjs --bind`, then commit, then `sdlc doctor` and `sdlc launch --dry-run` | The user is told the exact lines to add, and after adding them doctor and the launch accept the setup |
| INS-08 | gotcha | An existing `pre-commit` hook that ends with `exec`, or is not a shell script | Run `install.mjs`, then commit a change the sdlc checks refuse | The user's hook still works and the sdlc check runs, or the installer says it cannot install the hook there |
| INS-09 | misuse | A repository without a commit, or a directory that is not a repository | Run `install.mjs --bind` | One line names the reason and the fix, and nothing was changed |
| INS-10 | convenience | State after INS-01 | Run the same install command again | It changes nothing and says so |
| INS-11 | gotcha | An sdlc checkout whose `HEAD` is not pushed | Bind, then set up a clone on a machine without that checkout | The bind warns and names the remedy, and the clone's failure names the same remedy |
| INS-12 | error | A bound clone, a network source not yet trusted, or no network | Run the init script, with and without `--yes` and `--offline` | Exit 15 or 10 with one line that names the decision or the offline alternative |
| INS-13 | gotcha | A set-up repository, commits made from an IDE or Git client whose `PATH` has no `node` | Commit | The commit is checked, or fails with a message that says `node` was not found by the hook and what to do |
| INS-14 | convenience | A set-up repository with each `sdlc doctor` problem in turn (hooks removed, skill link missing, shim not on `PATH`) | Run `sdlc doctor` and follow each `fix:` line literally | Every fix line can be run as printed in the target repository and solves the problem |

## C2 Version binding and command resolution

**Name:** `version-binding`. **Goals:** (b), (c), (e), (f).

**Covers:** that the version a repository is bound to is the one every `sdlc` command, Git hook, launch and
session in it runs, that the user can see which version that is, and what happens when it cannot run.

**Leaves to other classes:** creating the first binding (C1); what a session does once the right version runs
(C3); interaction between repositories (C6); changing the binding (C7).

**Behavior at the recorded commit:**

- `.sdlc/binding.json` names the bundle id, its hash, the source commit and the Node range (WI-0281).
- The shim chooses in this order: `SDLC_BUNDLE`, refused when a binding pins another id unless
  `--force-binding-override`; the binding of `--repository <name>`; the nearest binding at or above the working
  directory; `<home>/current.json`, with a warning, or an error with `SDLC_STRICT=1`. It verifies the bundle
  before running it (`scripts/sdlc-shim.mjs`; WI-0282, WI-0301).
- A hook runs only when the worktree holds `.sdlc/binding.json`; `pre-commit` and `pre-push` fail when the shim
  is missing (`scripts/install.mjs`, `shimBlock`; WI-0285).
- A linked worktree uses the binding committed on its own branch (`.docs/release-methodology.md`).
- `sdlc version` names the id and the source (`scripts/sdlc-shim.mjs`, `main`); `sdlc doctor` checks the binding,
  bundle and `PATH` (`src/core/doctor.ts`, `runDoctor`).
- `sdlc launch` picks the bound bundle. `scripts/launch.mjs` itself reads no binding.

**Where the recorded commit is known to differ (source reading):**

- BND-04: in a worktree cut before the first binding, hooks do nothing, and `sdlc` takes the binding of a
  directory above the worktree when one has it and otherwise falls back to `current.json`
  (`.docs/release-methodology.md`, "Versions and installation").
- BND-10: `node <home>/<other id>/scripts/launch.mjs` run for the repository is not compared with its binding.
- BND-12: a session keeps the state scripts of the bundle it was launched from, while `sdlc` resolves the
  binding on each call.

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0367 (active): Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0338, WI-0344, WI-0354, WI-0364, WI-0365, WI-0368, WI-0385, WI-0386.

**Left to open work items** (the class does not repeat their tests):

- WI-0367: checkout bindings, their resolution and approval, and the line that validation adds in a branch behind the primary branch.
- WI-0344: that `sdlc version` reports the pinned bundle after a clean installation.
- WI-0367: which version a worktree of a branch behind the primary branch resolves.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| BND-01 | normal | Repository bound to bundle A, `current.json` names bundle B | Commit so that hooks run, and run `sdlc launch --dry-run` | The hooks and the launch use A, without a warning |
| BND-02 | normal | As BND-01 | Run the same from a subdirectory and from a linked worktree | All use A |
| BND-03 | convenience | A bound repository, an unbound one, and `SDLC_BUNDLE` set | Ask which version runs and why (`sdlc version`, `sdlc doctor`) | The output names the version, the bundle and what chose it |
| BND-04 | gotcha | A linked worktree on a branch cut before the first binding | Commit there | The user is told that the branch has no binding and that the commit is not checked |
| BND-05 | error | A fresh clone, or the bound bundle removed | Run `sdlc` and `git commit` | One line names the missing bundle and the command that installs it, and the commit is blocked, not passed unchecked |
| BND-06 | error | A file of the installed bundle changed | Run `sdlc` | It refuses with the bundle, the reason and a fix that works as written |
| BND-07 | misuse | Bound repository, `SDLC_BUNDLE` names another installed bundle | Run `sdlc` without and with `--force-binding-override` | Refused naming both ids and the flag; with the flag it runs with one warning |
| BND-08 | gotcha | A directory without a binding | Run `sdlc`, then again with `SDLC_STRICT=1` | A warning names the bundle used and how to bind; strict mode is an error |
| BND-09 | error | `.sdlc/binding.json` with merge conflict markers or invalid content | Run `sdlc` and commit | One line names the file and the fix, and the commit does not pass unchecked |
| BND-10 | gotcha | Repository bound to A | Run the `scripts/launch.mjs` of bundle B directly for it | It refuses or warns that the repository is bound to A |
| BND-11 | gotcha | Another `sdlc` earlier on `PATH` (a `yarn link` of a checkout) | Run `sdlc doctor` and `sdlc version` | Doctor names the other program and the fix |
| BND-12 | gotcha | A running orchestrator session of a repository bound to A | Commit a binding to B, then let the session continue | The session stops or warns; it does not mix A's scripts with B's CLI and hooks |

## C3 Launching and running the orchestrator

**Name:** `launch`. **Goals:** (c), (d), (f).

**Covers:** `sdlc launch` and `scripts/launch.mjs` for a target repository (preflight, trust, agent
definitions, skill, session environment) and a session's work there: dispatch, worktree preparation, gates,
reviews, integration, guard and state scripts.

**Leaves to other classes:** which bundle is launched (C2); where configuration values come from (C4); what the
work-item commands and hooks do (C5); two sessions of different repositories (C6).

**Behavior at the recorded commit:**

- The preflight refuses a repository without `master` or `main`, a main checkout on another branch, a launch
  from a linked worktree, missing managed hook blocks, an untrusted bundle directory (`--trust` writes the
  trust) and repository agent definitions that shadow bundle agents; it warns about modified tracked files, a
  gate that is not on `PATH` or does not fit the lockfile, and an empty `commitTrailer` (`scripts/launch.mjs`;
  WI-0284, WI-0300, WI-0331).
- A launch from a bundle runs `claude --add-dir <home>/<id> --agent sdlc-claude-entry` with `<home>/bin` first
  on `PATH`.
- `gates`, `worktreePreparation` and `testRunners` are empty by default (`config/defaults.json`; WI-0318,
  WI-0327).
- `scripts/launch.mjs` copies no script into the target repository.

**Where the recorded commit is known to differ (source reading):**

- LCH-05: with no gate configured the launch prints no warning (`checkGates`), so every gate run passes.
- Request intake and filing name `master` (C5), and the state script ignores the configuration layers until a
  session was launched. WI-0338 and WI-0389 own both, with their tests.
- LCH-12: the preflight's fix lines name `<bundle>/scripts/install.mjs --hooks` and `--skill`; that installer
  builds from a Git checkout, which a bundle directory is not. `sdlc skill install` is the command for the
  skill.

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0338 (active): Resolve the primary branch in one place, with a primaryBranch setting
- WI-0367 (active): Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0160, WI-0161, WI-0175, WI-0193, WI-0194, WI-0200, WI-0217, WI-0229, WI-0230, WI-0240, WI-0241, WI-0271,
WI-0306, WI-0308, WI-0310, WI-0316, WI-0325, WI-0329, WI-0333, WI-0334, WI-0335, WI-0336, WI-0339, WI-0341,
WI-0342, WI-0343, WI-0346, WI-0347, WI-0348, WI-0349, WI-0350, WI-0351, WI-0352, WI-0354, WI-0357, WI-0363,
WI-0368, WI-0369, WI-0370, WI-0371, WI-0372, WI-0374, WI-0375, WI-0376, WI-0377, WI-0378, WI-0379, WI-0380,
WI-0381, WI-0382, WI-0383, WI-0384, WI-0389, WI-0390, WI-0392, WI-0393, WI-0394, WI-0395.

**Left to open work items** (the class does not repeat their tests):

- WI-0338: the primary branch in dispatch, merge train and guard, and the branch the preflight's error names.
- WI-0389: what the state script reads before the first launch.
- WI-0372: shell writes into the sdlc home and agent overrides.
- WI-0369: per-repository agent overrides.
- WI-0342: the unattended dispatcher.
- WI-0367: launching a repository bound to a checkout.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| LCH-01 | normal | Set-up repository, `sdlc doctor` passes | `sdlc launch --dry-run`, then `sdlc launch` | The session starts with the dispatcher of the bound bundle and reports its state without further action |
| LCH-02 | error | A bundle Claude Code does not trust | `sdlc launch`, then `sdlc launch --trust` | The refusal names `--trust`; with it the session starts and the guard hooks run |
| LCH-03 | gotcha | The repository has `.claude/agents/<file>.md` with the name of a bundle agent | `sdlc launch` | Refused naming the files and what to do; the repository's other agents are unaffected |
| LCH-04 | error | Main checkout on a feature branch or detached, or launch from a linked worktree | `sdlc launch`, then follow the printed fix literally | The fix leads to a launch that passes the preflight |
| LCH-05 | gotcha | A repository with no gate configured anywhere | `sdlc launch` and run a work item | The user is told before work starts that nothing is checked, and how to set gates |
| LCH-06 | error | Gates that name `yarn` in a repository with `package-lock.json` | `sdlc launch` | A warning names the gate, the mismatch and where to change it |
| LCH-07 | normal | A repository with dependencies and `worktreePreparation` set | Let an implementer start a work item | The worktree is prepared and the gates run there without a manual step |
| LCH-08 | gotcha | As LCH-07 with `worktreePreparation` empty | Let an implementer start a work item | The failure says dependencies are missing in the worktree and names the setting |
| LCH-09 | gotcha | A repository that is not a Node.js project (for example Python), with its own gate commands | Run a work item from request to merge | No step assumes `package.json`, `yarn` or a `dist` directory |
| LCH-10 | normal | A set-up repository with one request | Let the session plan, review, implement, review and integrate it | The work item reaches `complete` on the primary branch without a step that only the sdlc repository has |
| LCH-11 | error | The primary branch fails its gates, or they cannot run because dependencies are missing in the main checkout | Let the dispatcher continue | The user is told which commit failed or could not be checked and what to do, and the signal clears after a fix |
| LCH-12 | convenience | A missing hook block, then a missing skill link | Run `sdlc launch` and follow each printed fix literally | Each fix works from an installed bundle |
| LCH-13 | misuse | A running session | An agent tries a forbidden action, such as `git push` or a write outside its worktree | The guard of the bound bundle refuses it |
| LCH-14 | convenience | A session already running for the repository | `sdlc launch` again | The user is told which session holds the repository and what to do |
| LCH-15 | gotcha | A repository with `scoring` set to `on` and no sdlc source checkout on the machine | Let a request be scored | The scorer finds its criteria in the installed bundle |

## C4 Per-repository orchestrator configuration

**Name:** `configuration`. **Goals:** (d), (f).

**Covers:** the files and options that set gates, counts, caps, models and policy for one repository: where they
live, what each accepts, which wins, how a user sees the result, and what is said about a mistake.

**Leaves to other classes:** how gates are run (C3); a committed key that another bound version does not know
(C6); converting legacy files during an upgrade (C7); what a release does with its settings (C5).

**Behavior at the recorded commit:** (SKILL.md, "Orchestrator configuration"; WI-0283, WI-0295)

- Six layers, lowest first: the bundle's `config/defaults.json`, `<home>/config.json`,
  `<home>/repositories/<slug>-<id8>/config.json`, `.sdlc/config.json` as committed on `master` or else `main`,
  the directory of `SDLC_CONFIG`, and launch options.
- The committed file takes team policy keys only; a machine-scope key is rejected with the file and key named.
- `<slug>` is the directory name of the main checkout.
- `sdlc config show [--origin]` prints the effective values; there is no command that writes them
  (`src/cli/commands/config/` holds `show` only).
- A legacy `.claude/sdlc-orchestrator.json` stops a launch only while the resolved gates are empty.

**Where the recorded commit is known to differ:**

- CFG-02: no command creates or edits the configuration.
- CFG-04: caps and concurrency of one repository cannot be committed.
- CFG-05: gates from the home file apply silently to a repository that commits none (queued draft
  `genadv-session-gates-checked-at-commit-not-inherited-from-home`).
- CFG-11 (source reading): the per-user file is found by the directory name and repository id, so a renamed
  checkout directory loses it.

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0338 (active): Resolve the primary branch in one place, with a primaryBranch setting
- WI-0389 (planned): BUG: the state script ignores the repository's configuration layers until a session has been launched

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0333, WI-0334, WI-0335, WI-0336, WI-0339, WI-0340, WI-0343, WI-0346, WI-0350, WI-0356, WI-0357, WI-0358,
WI-0359, WI-0360, WI-0361, WI-0362, WI-0363, WI-0365, WI-0374, WI-0378, WI-0380, WI-0381, WI-0386, WI-0392,
WI-0395.

**Left to open work items** (the class does not repeat their tests):

- WI-0338: the `primaryBranch` key, and which branch the committed file is read from.
- WI-0340: the `release` settings.
- WI-0389: what the state script reads before the first launch.
- WI-0336: how a model policy is used.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| CFG-01 | normal | `.sdlc/config.json` with gates committed on the primary branch | `sdlc config show --origin`, then a work item in a session | It shows those gates with the layer `repository`, and the session's gate runs are exactly those |
| CFG-02 | convenience | A newly bound repository without configuration | A user wants to set gates and follows the help and README.md | A documented command or template leads to a valid file without reading the schema |
| CFG-03 | misuse | A `caps` entry in the committed file | `sdlc config show` and `sdlc launch` | Refused naming the file and key and where the key may go |
| CFG-04 | convenience | A team that wants the same counts and caps for one repository only | Set them so that another clone gets them | A committed setting does it, or the output says that this is not possible |
| CFG-05 | gotcha | Gates in `<home>/config.json`, a repository that commits none | `sdlc launch` | The user is told that the gates come from the machine's file, not from the repository |
| CFG-06 | gotcha | A legacy `.claude/sdlc-orchestrator.json` beside a `.sdlc/config.json` with gates | `sdlc launch` | The user is told that the old file is ignored and where its values go |
| CFG-07 | error | Invalid JSON, an unknown key and a wrong value, one at a time, in each layer | `sdlc config show`, `sdlc launch` | One message names the file and key, and nothing starts |
| CFG-08 | gotcha | An edit of `.sdlc/config.json` that is not committed, or committed on another branch | `sdlc config show` | The user is told that the edit is not in effect and what to do |
| CFG-09 | normal | A running session | Commit a valid change, then an invalid one | The valid change applies at the next classification; the invalid one is reported and the last valid values stay |
| CFG-10 | convenience | Any set-up repository | Find the path of the per-user file for this repository | `sdlc config show` or the help names it |
| CFG-11 | gotcha | A repository with a per-user file, its checkout directory renamed or cloned under another name | `sdlc config show` | The settings still apply, or the user is told that the file for the old name is not used |
| CFG-12 | misuse | `SDLC_CONFIG` names a directory that does not exist | `sdlc config show`, `sdlc launch` and a commit | Each says that `SDLC_CONFIG` is wrong |
| CFG-13 | normal | Different caps and counts for two repositories in their per-user files | Launch each | Each session uses its own values |

## C5 Work-item commands, Git hooks and releases

**Name:** `records-and-hooks`. **Goals:** (a), (f).

**Covers:** daily use of a set-up repository: work-item commands and records, request intake, the Git hooks,
test-case tracing, the release checks, and how sdlc's own defects found there get back to sdlc.

**Leaves to other classes:** installing hooks (C1); which version the hooks run (C2); agents using these
commands (C3).

**Behavior at the recorded commit:**

- `pre-commit` validates staged work items with the bundle's schemas and checks planning branches, guidelines
  and test-case markers; directories without sdlc records are not validated (`scripts/git_hooks.mjs`,
  `preCommit`; WI-0187, WI-0242).
- `pre-push` checks SemVer tags and, for completed work items or a changed `package.json`, the release version
  on `main` or `master`; without `package.json` it skips that check; `sdlc.releasePolicy false` opts a clone out
  (`prePush`; WI-0146).
- `post-merge` prints a release reminder after every merge (`HOOK_NOTICES`).
- `work-item new`, `new edit`, `accept`, `reject`, `reconsider`, `withdraw`, `update-priority` and the request
  filer name `master` (`src/core/work-item-new.ts` line 32 and its siblings,
  `.claude/scripts/sdlc-request-filer.mjs` line 77).
- `work-item proof-check` runs vitest (`src/core/work-item-proof-check.ts`).
- Without `sdlcSourceRepository`, drafts about sdlc defects stay in the sdlc home and are not filed
  (SKILL.md, "Orchestrator configuration").

**Where the recorded commit is known to differ (source reading):**

- In a repository whose only branch is `main`, committing a request fails, because `refs/heads/master` does not
  exist (`src/git/git.ts`, `commitToBranch`). WI-0338 changes this, and WI-0338 and part `S01` of WI-0344 own
  its tests.
- REC-05: the post-merge reminder also appears on merges that have nothing to do with a work item.
- REC-08: only vitest is run by the proof check.

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0338 (active): Resolve the primary branch in one place, with a primaryBranch setting
- WI-0387 (planned): Remove requirement that push hook requires version tag 1.0.0

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0172, WI-0216, WI-0217, WI-0218, WI-0310, WI-0339, WI-0340, WI-0341, WI-0343, WI-0344, WI-0350, WI-0356,
WI-0357, WI-0358, WI-0359, WI-0360, WI-0361, WI-0362, WI-0363, WI-0367, WI-0381, WI-0382, WI-0384, WI-0388,
WI-0394.

**Left to open work items** (the class does not repeat their tests):

- WI-0338 and WI-0344 (part `S01`): the primary branch of work-item writes.
- WI-0387: the rule that requires version 1.0.0.
- WI-0218: several releases in one push.
- WI-0216, WI-0217, WI-0340, WI-0341 and WI-0344 (parts `S03` and `S04`): `sdlc release check` and `create`.
- WI-0388: recognizing tests in C# files.
- WI-0172: the release remote that a push of the primary branch may go to.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| REC-01 | normal | A set-up repository, its main checkout on the primary branch | Create a request with `sdlc work-item new`, then list and read it | It is committed on the primary branch and readable from any worktree |
| REC-02 | normal | A set-up repository | Commit, merge and push code that touches no work item | The hooks pass quickly and print nothing the user must act on |
| REC-03 | error | A staged work item with an invalid record, committed from a subdirectory and from a linked worktree | `git commit` | Blocked, with the file, the problem and a remediation that works in this repository |
| REC-04 | gotcha | A repository that already has a `.docs/work-items/` directory, a `schemas/` directory and an `INDEX.md` of its own | Set up, commit and create a request | The user's files are neither validated as sdlc records nor overwritten, and identifiers do not collide |
| REC-05 | convenience | A repository whose releases are not made this way | `git pull` with a merge | No reminder asks the user to tag or push, or it can be turned off |
| REC-06 | gotcha | A repository without `package.json`, or with its own version files or tag scheme | Complete a work item and `git push` | The push is not refused for a release convention the repository does not use, or the refusal names how to opt out |
| REC-07 | misuse | A feature branch with a SemVer tag | `git push` the tag | Refused with what to do instead |
| REC-08 | gotcha | A repository whose tests are not TypeScript, JavaScript or C# (for example Python), or use another runner than vitest | Commit marked tests, then run the trace check and `work-item proof-check` | Each either works or says plainly that it cannot; nothing passes because nothing was checked |
| REC-09 | convenience | A repository without a guidelines file and `acceptance` on | Create a request and let it be decided | The user is told that the file is missing and how to create it |
| REC-10 | convenience | No `sdlcSourceRepository` set | An agent finds an sdlc defect | The user is told where the draft is and how to send it to sdlc |
| REC-11 | error | Git has no `user.name` and `user.email` | `sdlc work-item new` | One message names the two settings, and nothing was changed |
| REC-12 | misuse | A linked worktree or a planning branch | Commit a file outside what the branch allows | Refused with the reason and the command to unstage |

## C6 Several repositories at different versions

**Name:** `multiple-repositories`. **Goals:** (b), (e), (f).

**Covers:** two or more repositories on one machine bound to different versions: that installing, using or
running one does not change the behavior or validation of another, and the machine-wide state they share.

**Leaves to other classes:** one repository's own resolution (C2); the layers of one repository's configuration
(C4); upgrading, pruning and uninstalling (C7).

**Behavior at the recorded commit:**

- Bundles are installed side by side and are read-only and verified (WI-0280, WI-0282).
- Each repository has a binding and a registry entry; `--repository <name>` selects a registered one and
  refuses an ambiguous name (`scripts/sdlc-shim.mjs`; WI-0281).
- Each bundle validates with its own schemas unless a configuration selects another schema registry
  (`scripts/build-bundle.mjs`, `COPIED_DIRECTORIES`; SKILL.md, "Current CLI boundary").
- Shared by all versions: `<home>/config.json`, `current.json`, the registry, the steward lock, the
  shim, `<home>/bin/init.mjs` and the skill link `~/.claude/skills/sdlc` (`src/core/skill-links.ts`).
- `gateConcurrency` limits gate runs of one repository's worktrees only (the state script's `gate-run`).

**Where the recorded commit is known to differ (source reading):**

- MUL-05: the default skill link is one per user (`~/.claude/skills/sdlc`), so it matches at most one bound
  version; `sdlc doctor` warns in the repositories bound to another.
- MUL-12: an install from a checkout or with `--from-bundle` replaces the shared shim with its own bundle's
  copy, older ones included.

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0367 (active): Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself
- WI-0384 (active): Let a request's dependsOn name work items in other repositories, and hold planning until they are planned

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0194, WI-0200, WI-0338, WI-0354, WI-0357, WI-0359, WI-0364, WI-0365, WI-0369, WI-0370, WI-0372, WI-0374,
WI-0377, WI-0385, WI-0386, WI-0395.

**Left to open work items** (the class does not repeat their tests):

- WI-0367: the choice between bundle and checkout bindings in one command after the other.
- WI-0384: `dependsOn` of requests across repositories.
- WI-0200: the questions script over several repositories.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| MUL-01 | normal | Repository T1 bound to bundle A, T2 to bundle B | Alternate commits that run hooks, and `sdlc launch --dry-run`, between them in one terminal and in two | Each uses its own bundle, without warnings |
| MUL-02 | normal | As MUL-01, B's schemas differ from A's | Commit a record in each that is valid for its own version | Both pass; neither is validated with the other's schemas |
| MUL-03 | gotcha | A record written by B copied into T1 | `sdlc work-item validate` and a commit in T1 | Refused with a message that names the schema and the version that wrote or can read it |
| MUL-04 | gotcha | A `.sdlc/config.json` key that only B knows, committed in T1 | `sdlc config show` in T1 | Refused naming the key and that this version does not know it |
| MUL-05 | gotcha | As MUL-01 | `sdlc skill install --tool claude` in T1, then in T2; open a session in each | Each session follows the guide of its own version, or the user is told which it follows |
| MUL-06 | gotcha | A key in `<home>/config.json` that only the newer version knows | `sdlc config show --origin` in both repositories | The newer version shows the key with its origin; the older one names the file and key it cannot use |
| MUL-07 | normal | As MUL-01 | Launch a session in each at the same time and let both work | Claims, locks, state, scratch files and `PATH` stay separate |
| MUL-08 | gotcha | A terminal set up with `. scripts/init.sh` in T1 | `cd` to T2 and run `sdlc` | T2's version runs |
| MUL-09 | misuse | Two registered repositories with the same directory name | `sdlc --repository <name> work-item list` | Refused naming both and how to choose |
| MUL-10 | normal | As MUL-01 | From T1, `sdlc --repository T2 work-item list` | T2's records are read with T2's version |
| MUL-11 | gotcha | A work item of T1 depends on a work item of T2 | Read the dependency status from T1 while T2 is bound to a newer version | The status is right, or T1 says that it cannot read the newer record |
| MUL-12 | gotcha | B is newer than A and the shim of B is installed | Run the init script of T1 on this machine, then use T2 | T2 behaves as before: the shim was not replaced by an older one, or the older one handles T2 and the user was warned |
| MUL-13 | gotcha | Sessions in T1 and T2 running gates at the same time | Watch gate runs | The limit on concurrent gate runs is documented, and both finish without time-limit failures caused by the other |
| MUL-14 | misuse | As MUL-01 | `sdlc use B`, meant to change the version of T1 | The output of `use` says that bound repositories keep their version and names how to rebind one |

## C7 Upgrade, rebind, removal and recovery

**Name:** `upgrade-and-recovery`. **Goals:** (a), (b), (e), (f).

**Covers:** changing what a set-up repository or machine has: upgrade, rollback, unbinding, pruning,
uninstalling, migrating the legacy layout, moving a checkout, and recovering from an interrupted or damaged
state.

**Leaves to other classes:** the first setup (C1); how a command picks a bundle (C2); running two versions side
by side (C6).

**Behavior at the recorded commit:**

- `install.mjs --bind` and `sdlc bind <id>` rebind in one commit and refuse a downgrade without
  `--allow-downgrade`; an install without `--bind` from another version is refused in a bound repository
  (`runBundleInstall`; WI-0287).
- `post-merge` and `post-checkout` print a notice when the binding changed (WI-0285).
- `sdlc unbind`, `sdlc bundle prune` (keeps what the registry, `current.json` and bindings of registered places
  reference) and `sdlc uninstall` remove (WI-0287, WI-0289).
- `sdlc migrate`, and a bind, move a legacy layout forward; `migrate --rollback` restores links (WI-0290,
  WI-0298).
- README.md "Recovery messages" lists messages and fixes.

**Where the recorded commit is known to differ:**

- There is no one-command upgrade to a tagged version. WI-0354 and WI-0386 are open for it and own its tests.
- UPG-07 (source reading, `src/core/bundle-prune.ts`): a clone that was never registered is not among a
  bundle's references, so the bundle can be removed once it is not among the newest unreferenced ones kept.
- UPG-09: a moved checkout stays in the registry and no command removes one entry (queued draft
  `WI-0004-implementer-missing-registered-root`).

**Open work items:**

Complete before the class's work item starts, because the class tests their behavior:

- WI-0367 (active): Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself

Also add or change behavior of this class, and are not prerequisites (titles in "Open work items at the recorded
commit"):

WI-0338, WI-0344, WI-0353, WI-0354, WI-0364, WI-0365, WI-0369, WI-0371, WI-0383, WI-0384, WI-0385, WI-0386.

**Left to open work items** (the class does not repeat their tests):

- WI-0344: upgrade and rollback of a repository, including the refused downgrade.
- WI-0354: `sdlc install` with its version choice.
- WI-0367: rebinding from or to a checkout, and which binding a worktree of a branch behind resolves.

**Use cases:**

| ID | Kind | Starting state | Action | Expected result |
| --- | --- | --- | --- | --- |
| UPG-01 | normal | A repository bound to A with a skill link and configuration, the newer B installed | Upgrade to B, then run `sdlc doctor` and launch | Doctor passes after the fixes it names, the skill and the launch are B's, and the configuration is kept |
| UPG-02 | gotcha | Work items in progress in linked worktrees | Upgrade on the primary branch and continue them | The user is told that those branches still use the old binding and how they get the new one |
| UPG-03 | gotcha | A running orchestrator session | Upgrade the repository and read what the command prints | It names the running session and says to restart it, or refuses while it runs |
| UPG-04 | gotcha | A teammate's clone, bundle of the new binding not installed | `git pull` the upgrade, then commit | The notice on pull names the command that installs the new bundle |
| UPG-05 | normal | A bound repository | `sdlc unbind` | One commit removes the binding, the output says what is left in the repository and on the machine, and commits work afterwards |
| UPG-06 | normal | Two registered repositories and one unregistered clone | `sdlc uninstall`, then commit in each | Registered repositories commit without sdlc; the unregistered clone's failure says what to do |
| UPG-07 | gotcha | An unregistered clone bound to an old bundle | `sdlc bundle prune` | The bundle is kept, or the command says which clones it cannot know about |
| UPG-08 | error | An install or build interrupted, and a bundle directory damaged | Run the install again | It completes, or names the manual step |
| UPG-09 | gotcha | A repository directory moved or deleted | `sdlc --repository <name> work-item list`, then clean the registry | The message says the directory is missing, and a command removes that entry |
| UPG-10 | gotcha | A repository in the legacy layout of WI-0169, with `.claude/sdlc-orchestrator.json` | Upgrade to the installed model | Legacy files and links are replaced, the configuration values are kept, and nothing is edited by hand |
| UPG-11 | error | Records written under B | Roll back to A with `--allow-downgrade` | The rollback warns that records written by B may not validate under A and names how to check |
| UPG-12 | convenience | Each row of README.md "Recovery messages" that no other use case of this document produces | Produce the state and follow the fix | The message appears as documented and the fix works as written |

## Request drafts

One draft per class was queued in the approval queue of the sdlc repository's main checkout
(`.claude/.scratch/sdlc-work-item-new/requires-approval/<key>.md`). No open work item tests all use cases of
any class, so every class has a draft. All seven were approved and filed on master on 2026-12-28, after the
recorded commit. The `Request-Draft:` line of each filing commit holds the key.

| Class | Key | Title |
| --- | --- | --- |
| C1 | `WI-0244-implementer-installation` | Test installing and first setting up sdlc in another repository |
| C2 | `WI-0244-implementer-version-binding` | Test that the bound sdlc version is the one every command, hook and session runs |
| C3 | `WI-0244-implementer-launch` | Test launching and running the orchestrator from an installed repository |
| C4 | `WI-0244-implementer-configuration` | Test the per-repository orchestrator configuration of an installed repository |
| C5 | `WI-0244-implementer-records-and-hooks` | Test work-item commands, Git hooks and release checks in another repository |
| C6 | `WI-0244-implementer-multiple-repositories` | Test several repositories at different sdlc versions on one machine |
| C7 | `WI-0244-implementer-upgrade-and-recovery` | Test upgrade, rebind, removal and recovery of an installed repository |

Filed work items: C1 WI-0397, C2 WI-0402, C3 WI-0398, C4 WI-0396, C5 WI-0400, C6 WI-0399, C7 WI-0401.

Three further drafts were queued after that filing, and the user decided them on 2026-12-28:

- `WI-0244-implementer-installation-edit`, approved and filed as commit `6d45716a4`, edits the request of
  WI-0397. It corrects the statement that a target repository has no `scripts/install.mjs` (`sdlc bootstrap`
  writes one) and leaves the bind refusals that WI-0338 already asks for to WI-0338.
- `WI-0244-implementer-records-and-hooks-edit`, approved and filed as commit `b8a8337e8`, edits the request of
  WI-0400. It leaves the release remote that a push of the primary branch may go to to WI-0172, as class C5
  says.
- `WI-0244-implementer-installation-2`, rejected and never filed, was written as a replacement of the first
  draft, three minutes after that draft had already been filed, and would have filed a second work item for C1.
  Its text says that it supersedes the first draft. It does not: WI-0397 is the one work item for C1.

## Open work items at the recorded commit

Every open work item and the classes whose behavior it adds or changes, judged from its request text or its
requirements and owned paths. An entry without a class says why.

| Work item | Status | Title | Classes |
| --- | --- | --- | --- |
| WI-0160 | active | Support merging work-item as-is w/ passing gates w/ new work item added | C3 |
| WI-0161 | active | Prevent needs-user items from blocking dispatch | C3 |
| WI-0168 | active | Prepare reliability guardrail work items | none: research about the sdlc repository only |
| WI-0172 | active | Formalize release to github origin/master | C5 |
| WI-0175 | active | Let the dispatcher flag the steward and the stability improver after repeated failures | C3 |
| WI-0193 | active | Agent scratch file names collide between rounds of the same role | C3 |
| WI-0194 | active | Ensure steward can review other repositories | C3, C6 |
| WI-0200 | planned | Script to poll human-questions for human operator to monitor | C3, C6 |
| WI-0211 | active | Give the hostile Git configuration guard's child runs a private temporary directory | none: the test suite of the sdlc repository only |
| WI-0216 | active | Add sdlc release check: compute the next release version and check the release gates | C5 |
| WI-0217 | planned | Add sdlc release create: make the release commit and annotated tag locally after the gates pass | C3, C5 |
| WI-0218 | planned | Check each pushed release in pre-push by the release version rule | C5 |
| WI-0229 | planned | Count the split and scope-request-review stages as waiting in sdlc-status | C3 |
| WI-0230 | planned | Split: send every wrap-up to review and let the dispatcher withdraw a flagged split | C3 |
| WI-0240 | active | BUG: the agent guard blocks the read-only sdlc work-item new --help | C3 |
| WI-0241 | active | Dispatcher: a planner that records a planning wait has not stopped on a failed precondition | C3 |
| WI-0244 | active | Prepare tests to ensure functionality in installed repositories | none: this work item |
| WI-0271 | planned | Agent guard: quotes in a comment or non-data heredoc body must not hide commands after a stripped data heredoc | C3 |
| WI-0306 | active | Have the implementer finish only when sdlc work-item trace exits 0 | C3 |
| WI-0308 | active | Dispatch ranking must not count a withdrawn work item as a waiter that raises the priority of the work items it depends on | C3 |
| WI-0310 | planned | BUG: request drafts that do not parse are offered for approval, and approving one can only fail | C3, C5 |
| WI-0316 | planned | Match glob entries of forbiddenFileWrites and forbiddenFileReads in scope-request checks | C3 |
| WI-0317 | planned | Keep the test suite independent of a caller's SDLC_CONFIG | none: the test suite of the sdlc repository only |
| WI-0325 | active | Add STATE gate-wait: wait for the result of gate runs already started, without watching process names | C3 |
| WI-0326 | planned | Keep two work items that add or reword a command of one group from conflicting on the group's golden help file | none: the golden help files of the sdlc repository only |
| WI-0329 | planned | gate-run: do not execute a command a second time while the same agent's run of it for the same work item is still waiting or running | C3 |
| WI-0333 | active | Model policy: stage context and canonical planning counts | C3, C4 |
| WI-0334 | planned | Model policy: typed rule evaluator and upgrade/default compatibility | C3, C4 |
| WI-0335 | planned | Model policy: trusted function worker, module pinning and mediated repository read | C3, C4 |
| WI-0336 | planned | Model policy: dispatch integration, modelDecision evidence and policy snapshot lifecycle | C3, C4 |
| WI-0338 | active | Resolve the primary branch in one place, with a primaryBranch setting | C1, C2, C3, C4, C5, C6, C7 |
| WI-0339 | planned | Accept requests from an authorized program once, even when the response is lost | C3, C4, C5 |
| WI-0340 | planned | Make sdlc release check work in any repository, with release settings and a first baseline | C4, C5 |
| WI-0341 | planned | Make sdlc release create work in any repository, with a receipt and safe recovery | C3, C5 |
| WI-0342 | planned | Define a supported way to start, watch and stop an unattended dispatcher | C3 |
| WI-0343 | request only | Release automatically and push each release to its Git remote, with configurable checks that can block it | C3, C4, C5 |
| WI-0344 | planned | Prove each adopted sdlc bundle from a clean installation, including upgrade and rollback | C1, C2, C5, C7 |
| WI-0346 | planned | Run agents and controllers under separate, enforced identities | C3, C4 |
| WI-0347 | active | Have agents maintain and consult INDEX.md at the repository root for finding things, from code areas to research, documentation, concepts, guidelines and vision | C3 |
| WI-0348 | request only | Define which decisions agents take themselves with a recorded default and which they ask the user | C3 |
| WI-0349 | planned | Report the agent runs, rounds and waits of a work item that produced no progress, and the state of the main checkout that holds integrations | C3 |
| WI-0350 | request only | Wire the reliability check commands into Git hooks and review gates once agents have used them | C3, C4, C5 |
| WI-0351 | planned | gate-run: hold one turn for a sequence of gates, and give a waiting integrator the next free turn | C3 |
| WI-0352 | active | gate-run: do not make a record validation wait for a gate turn behind full-suite runs | C3 |
| WI-0353 | planned | Set the primary branch at bind and install | C1, C7 |
| WI-0354 | planned | Add sdlc install: set up a repository with one command, from a version tag, --latest or --latest-tag | C1, C2, C3, C6, C7 |
| WI-0356 | active | Release stage contract: design and schemas for stages, hooks, retries, environments and receipts | C4, C5 |
| WI-0357 | planned | Release stage runner: run pre, action and post invocations with retries, time limits and logs | C3, C4, C5, C6 |
| WI-0358 | request only | Release configuration commands: init, show, validate, add, remove and move for .sdlc/release/ | C4, C5 |
| WI-0359 | request only | Package stage and sdlc release deliver: hashed artifacts, a local package store and resumable delivery | C4, C5, C6 |
| WI-0360 | request only | Publish stage: send a release's packages to several destinations with separate receipts | C4, C5 |
| WI-0361 | request only | GitHub Releases destination: publish a release's files to GitHub with the user's gh login | C4, C5 |
| WI-0362 | request only | Deploy stage: named environments with health checks, order and hooks | C4, C5 |
| WI-0363 | request only | Promote and roll back releases between environments | C3, C4, C5 |
| WI-0364 | request only | Release installer files: install.sh and a single-file sdlc command | C1, C2, C6, C7 |
| WI-0365 | request only | Add sdlc update, and let sdlc install use release archives | C1, C2, C4, C6, C7 |
| WI-0366 | request only | Release sdlc itself on merge: tag, push and publish the installer to GitHub | C1 |
| WI-0367 | active | Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself | C1, C2, C3, C5, C6, C7 |
| WI-0368 | request only | Rebuild the sdlc checkout after each sdlc release, so the sdlc repository runs the released code | C2, C3 |
| WI-0369 | planned | Load per-repository agent definition overrides at launch | C3, C6, C7 |
| WI-0370 | request only | Show which agent definitions are in force and record them with each run | C3, C6 |
| WI-0371 | request only | Create, compare, apply and revert agent overrides, with their history | C3, C7 |
| WI-0372 | planned | Close the guard's shell-write gap for the sdlc home and agent overrides | C3, C6 |
| WI-0373 | active | Update the agent metrics design: local run journal, optional Vector history and the definition that ran | none: a design document only |
| WI-0374 | request only | Add the local run journal, its settings and the per-repository metrics switch | C3, C4, C6 |
| WI-0375 | request only | Record every agent run in the metrics journal | C3 |
| WI-0376 | request only | Reconcile agent runs that have no recorded end | C3 |
| WI-0377 | request only | Add `sdlc usage report`: usage, cost and outcomes from the metrics journal | C3, C6 |
| WI-0378 | request only | Export recorded agent runs to Vector | C3, C4 |
| WI-0379 | request only | Compare agent definitions by work-item complexity | C3 |
| WI-0380 | request only | Trial agent override drafts in controlled experiments with two or more variants | C3, C4 |
| WI-0381 | request only | File proven agent overrides to the sdlc repository as `[steward-tested]` drafts | C3, C4, C5 |
| WI-0382 | planned | Have the upgraded planner write agent-definition text as part of the requirements | C3, C5 |
| WI-0383 | request only | Triage `[steward-tested]` drafts in batches and turn suitable ones into one agent-definition upgrade | C3, C7 |
| WI-0384 | active | Let a request's dependsOn name work items in other repositories, and hold planning until they are planned | C3, C5, C6, C7 |
| WI-0385 | request only | Remove the machine-wide scripts/init.mjs (<home>/bin/init.mjs) and let the repository init script print the PATH code itself | C1, C2, C6, C7 |
| WI-0386 | request only | sdlc upgrade command | C1, C2, C4, C6, C7 |
| WI-0387 | planned | Remove requirement that push hook requires version tag 1.0.0 | C5 |
| WI-0388 | active | work-item trace: recognize tests in C# test files | C5 |
| WI-0389 | planned | BUG: the state script ignores the repository's configuration layers until a session has been launched | C3, C4 |
| WI-0390 | request only | Design feature branches as merge targets, with a single integrator per merge-target branch | C3 |
| WI-0391 | request only | Check the hostile Git configuration guard's time limit under overlapping suites and fit it if needed | none: the test suite of the sdlc repository only |
| WI-0392 | request only | Recovery session 1/3: run a dedicated, confined Claude instance that can unblock a stuck work item | C3, C4 |
| WI-0393 | request only | Recovery session 2/3: let the dispatcher recommend and start a recovery session once the owner approves | C3 |
| WI-0394 | request only | Recovery session 3/3: steward review of every recovery session, and [escape-hatch] drafts for root causes | C3, C5 |
| WI-0395 | request only | Restrict agentic access to directories in alignment with their expected duties | C3, C4, C6 |

## Limitations

- The classes and use cases come from reading the sources, documents and work-item records at the recorded
  commit, and from queued drafts where named. No installation was run.
- The classification of open work items rests on their request texts, or their objectives, requirements and
  owned paths. A work item that is only a request can change its content when it is planned.
