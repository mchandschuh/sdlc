---
title: "BUG: [installer] A bound repository gets no init script of its own, and its pinned sdlc cannot be reinstalled"
priority: urgent
authoredBy: claude
fromRepository: personal-tracker
---

## Intent

A repository that uses sdlc carries its own init script. Running it makes the terminal use exactly the sdlc version the repository is bound to, installing that version first when the machine does not have it. That is what protects a repository from a schema change in a newer sdlc.

## Observed

In `personal-tracker`, bound on 2026-12-03 with `node scripts/install.mjs --bind` from the sdlc checkout at `d6fce23b` (bundle `0.16.0-ca62dfdda8ec`):

1. **The binding commit puts no script in the repository.** It adds `.sdlc/binding.json` and removes `.sdlc/version.json` and the six `.sdlc/scripts/*.mjs`. The repository is left with nothing to run. A setup script is written only by a separate, optional command, `sdlc bootstrap`, which the install report and the binding commit never mention.

2. **The init script is machine-wide, not the repository's.** `init.mjs` is installed at `<home>/bin/init.mjs`. It does not exist on a machine before an install, so it cannot be the entry point of a fresh clone. It only puts the shim on PATH; when the pinned bundle is missing it exits 1 and installs nothing.

3. **The shim's recovery message names a script that does not exist.** With the pinned bundle absent, the shim prints `run the repository's setup script, or bundle install`. No such script is in the repository unless someone ran `sdlc bootstrap` and committed the result.

4. **The pinned version cannot be obtained again.** The binding records `source.commit d6fce23b`, `tag: null`, `archives: []`. That commit is not on the remote the binding names (`origin/master` is at `f576cb89`, 2,327 commits behind local master). With an empty home, in a clone with the script `sdlc bootstrap` writes:
   - `node scripts/install.mjs --offline --yes` exits 10 (bundle not installed).
   - `node scripts/install.mjs --sdlc <the sdlc checkout> --offline --yes` exits 12: the checkout is at the tip of master, not at the pinned commit. It moves with every merged work item, so this holds minutes after any bind.
   - The remaining route, a clone of the source URL at the pinned commit, cannot succeed, because the remote does not have the commit. (Not run; it follows from `git ls-remote`.)
   So the only copy of the pinned sdlc is the directory `<home>/0.16.0-ca62dfdda8ec`. If it is pruned or lost, or the repository is cloned on another machine, the repository cannot run sdlc at its bound version. `install.mjs --bind` gave no warning that it was pinning a commit that exists nowhere but in a moving local checkout.

What does work: with the bundle installed, the shim and `init.mjs` run the bound bundle and refuse, with one line, when it is missing. There is no silent fall-through to another version inside a bound repository.

## Where the series went wrong

The code matches its work items; the work items do not match the intent.

- **WI-0287** (REQ_010) specifies `init.mjs` as a file of the sdlc home that only registers PATH. Its request text said "installs the shim and the PATH link"; nothing asked for a repository script, and REQ_003 limits the binding commit to the binding and the removed legacy files.
- **WI-0288** makes the repository script optional and separate (`sdlc bootstrap`), and gives it setup only, not terminal registration.
- **WI-0290** (TC-NO-TRACKED-ARTIFACTS) asserts that the tracked paths after install and bind "differ only by the binding and the removed legacy files", which fixes the absence of a repository script as the expected result.
- No test binds from a checkout whose commit is unpublished and then reinstalls from an empty home after the checkout has moved. WI-0288's fresh-clone tests use a local checkout that is still at the pinned commit.

## Required behavior

1. `install.mjs --bind` and `sdlc bind` commit the repository's own init script in the binding commit (path to be decided by the planner; `scripts/init.mjs` is the owner's expectation). A later bind to another bundle refreshes it in the same commit.
2. That one script, evaluated in a terminal of a clone, ends with `sdlc` on that terminal's PATH running the bound bundle: it installs the pinned bundle when it is missing (what the bootstrap script does today) and then registers the terminal (what `<home>/bin/init.mjs` does today). It holds no sdlc code and no path into an sdlc installation or checkout.
3. A bind never pins something that cannot be obtained again. When the commit is not reachable from the remote the binding names and no archive is recorded, the bind either records a source the pinned bundle can be rebuilt from, or refuses with one line that names the cause and the fix. The planner compares the options (keep a packed archive of the bundle in the home and name it in the binding; build from the pinned commit of the local checkout's object store when `--sdlc` names a checkout that contains the commit but is not at it; refuse an unpublished commit) and records the choice.
4. The shim's and `init.mjs`'s "not installed" messages name the script that the repository actually has.
5. `sdlc doctor` reports, in one line, a bound repository that has no init script and a binding whose source cannot be fetched.
6. README.md and SKILL.md describe the flow as implemented.

## Reproduction

Observed on 2026-12-04 with the installed bundle `0.16.0-ca62dfdda8ec`. Every step uses a throwaway clone and a temporary HOME, so the real sdlc home and registry are not touched. `$SDLC` is the sdlc checkout, `$BOUND` a repository bound with `install.mjs --bind` at an earlier commit of that checkout, and `$REAL` the real home directory.

```bash
T=$(mktemp -d); mkdir "$T/home"
git clone -q "$BOUND" "$T/clone" && cd "$T/clone"

# 1. The bound repository tracks no script.
git ls-files .sdlc scripts | grep -E 'init|install'      # prints nothing
git show --stat "$(git log -1 --format=%H -- .sdlc/binding.json)"   # binding.json added, legacy files removed, nothing else

# 2. The pinned commit is not obtainable.
PIN=$(node -p "require('./.sdlc/binding.json').sdlc.source.commit")
node -p "JSON.stringify(require('./.sdlc/binding.json').sdlc.source.tag) + ' ' + require('./.sdlc/binding.json').sdlc.archives.length"   # null 0
git -C "$SDLC" rev-parse HEAD                              # differs from $PIN: the checkout moved
git -C "$SDLC" ls-remote origin | grep "$PIN"              # prints nothing: the remote does not have it

# 3. The optional setup script cannot install the pinned bundle from an empty home.
"$REAL/.sdlc/bin/sdlc" bootstrap                           # writes scripts/install.mjs, uncommitted
HOME="$T/home" node scripts/install.mjs --print-id         # 0.16.0-ca62dfdda8ec, exit 0
HOME="$T/home" node scripts/install.mjs --offline --yes    # exit 10: not installed, --offline forbids fetching
HOME="$T/home" node scripts/install.mjs --sdlc "$SDLC" --offline --yes
#   exit 12: "the sdlc checkout ... is at <tip>, not at the pinned commit <PIN>"

# 4. The machine-wide init script and the shim refuse, and the shim names a script the repository does not have.
git clean -fq scripts/install.mjs
HOME="$T/home" node "$REAL/.sdlc/bin/init.mjs"             # exit 1: "... not installed ...; install it (`install.mjs` from a checkout of that version ...)"
HOME="$T/home" node "$REAL/.sdlc/bin/sdlc.mjs" version     # exit 1: "... not installed ...; run the repository's setup script, or `bundle install` ..."
```

Expected instead: step 1 lists the repository's init script; evaluating that script in step 3's conditions (empty home, checkout moved, no network) installs the bound bundle and puts `sdlc` on PATH; the messages of step 4 name that script.

Not run: a network clone of the source URL at the pinned commit. That it fails follows from step 2.

## Proposed test cases

All in new test files under `tests/install/`, with a temporary HOME, a committed fixture sdlc checkout and no network, as the series' tests are.

| Test case | Setup | Expected |
|---|---|---|
| TC-BIND-COMMITS-INIT | `install.mjs --bind` in a consumer repository on main | The one binding commit contains `.sdlc/binding.json` and the init script, executable, and no other added path. `sdlc bind <id>` gives the same commit. |
| TC-REBIND-REFRESHES-INIT | A bound repository, then a bind to a second bundle whose init template differs | One commit changes the binding and the script together. A bind to the bundle already bound makes no commit. |
| TC-BIND-ADDS-INIT-TO-BOUND | A repository bound before this fix (binding, no script), then `install.mjs --bind` for the same bundle | One commit adds the script and leaves the binding's bytes and `repositoryId` unchanged. |
| TC-INIT-HOLDS-NO-SDLC | The committed script | It imports Node.js built-in modules only, and its text holds no path of the sdlc home, of the checkout, or below `/home/`. |
| TC-INIT-INSTALLED-REGISTERS | Bundle installed; a `sh` process in the clone evaluates the script twice | `<home>/bin` is on PATH once, at the front; `sdlc version --json` reports the bound id with source `pin`; no bundle file is touched and no network call is made. |
| TC-INIT-INSTALLS-MISSING | Empty home, fresh clone, the fixture checkout advanced by one commit after the bind, no network | Evaluating the script installs the bound bundle with the pinned hash, sets the clone up (hooks, registry), and `sdlc version --json` reports the bound id with source `pin`. The temporary build directory is gone. |
| TC-INIT-FAILURE-LEAVES-PATH | Empty home and a binding whose source cannot be obtained | The script prints nothing on standard output, one line on standard error naming the cause and the fix, exits non-zero, and evaluating its output leaves PATH as it was. |
| TC-INIT-TWO-REPOSITORIES | Two clones bound to two bundles, each with a `sh` process that evaluates its own repository's script | Each reports its own bound id; neither changes `current.json`. |
| TC-BIND-UNPUBLISHED-COMMIT | `install.mjs --bind` from a fixture checkout whose HEAD is not on its remote, with no archive | Either the binding names a source from which TC-INIT-INSTALLS-MISSING passes, or the bind exits non-zero with one line and writes nothing: no binding, no commit, no registry entry. Which of the two is the planner's recorded decision; the test asserts that one. |
| TC-RECOVERY-NAMES-SCRIPT | Bound clone, bundle absent | The "not installed" lines of the shim, of the pre-commit hook and of `<home>/bin/init.mjs` name the path of the script the repository tracks. |
| TC-DOCTOR-INIT | A bound repository without the script; a binding whose source cannot be obtained | `sdlc doctor` exits 1 with one line for each, naming the fix; with both in order it prints `ok` for them. |
| WI-0290 TC-NO-TRACKED-ARTIFACTS (amended) | As today | The tracked paths after install, bind, hooks, a launch dry run and a commit differ by the binding, the init script and the removed legacy files. |

## Acceptance

- The reproduction above, repeated after the fix, ends with the bound bundle installed and `sdlc` on PATH from the repository's own script.
- Every proposed test case passes, and the gates pass.
- README.md and SKILL.md describe the repository init script, what a bind commits, and what a bind does with an unpublished commit.

## Out of scope

- How the sdlc repository itself is developed against an installed sdlc (WI-0295).
- The registry migration defect (WI-0298).
