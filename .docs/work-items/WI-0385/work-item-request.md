---
title: Remove the machine-wide scripts/init.mjs (<home>/bin/init.mjs) and let the repository init script print the PATH code itself
priority: low
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0364
---

## Observed need

The sdlc repository holds two init scripts with similar names. This request is about one of them only:

- `scripts/init.mjs` of the sdlc repository: the machine-wide script that `scripts/install.mjs` installs as `<home>/bin/init.mjs`. It prints
  the shell code that puts `<home>/bin` first on the PATH of one terminal (`eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"`), and
  with `--remove` the code that takes it off. **This is the file to remove.**
- `scripts/init-template.mjs`, which every bind commits into a bound repository as that repository's own `scripts/init.mjs`. It stays.

The owner asked on 2026-12-25 whether `scripts/init.mjs` can be removed now that `sdlc launch` exists.

`sdlc launch` alone does not replace it: `sdlc launch` is found through PATH, so `sdlc` must be on PATH first. The transition inventory
recorded that reason as "no change" for this file (`.docs/transition-scripts-to-sdlc-commands/recommendations.md`, the row for
`scripts/init.mjs`): "It prints the shell code that puts `<home>/bin` on a terminal's `PATH`, so it runs before `sdlc` can be found; an
`sdlc` command cannot put `sdlc` on the path it is looked up from." This request reverses that row.

What makes the file removable is WI-0331, not `sdlc launch`: a bound repository now has `. scripts/init.sh` (PATH for one terminal) and
`node scripts/init.mjs --persist` (PATH for every new terminal), and `sdlc doctor` names those two as the PATH fix. The machine-wide script
is a third way to do the same thing. It cannot be deleted as it stands, because these still depend on it:

- `scripts/init-template.mjs`, `registerShell`: runs `<home>/<id>/scripts/init.mjs` of the bound bundle to get the shell code it prints,
  and fails with "the bundle ... has no scripts/init.mjs, so the shell cannot be registered" when the file is missing.
- `scripts/install.mjs`: copies the bundle's `scripts/init.mjs` to `<home>/bin/init.mjs` in the default run and in `--from-bundle`, and
  names it in its help text and its report.
- `src/core/legacy-migration.ts`: `sdlc migrate` refuses the removal and `--dry-run` when `<home>/bin/init.mjs` is missing, and prints the
  `eval` line that runs it.
- `src/core/doctor.ts`: `INIT_EVAL` holds that `eval` line.
- `scripts/init.mjs --remove` has no equivalent elsewhere for one terminal.
- README.md, SKILL.md, the help of `migrate`, the golden help files under `tests/fixtures/cli-help/` and the tests of WI-0287, WI-0290,
  WI-0299 and WI-0331 describe or pin the file and the `eval` line.

The owner's direction, on 2026-12-25: better than a per-terminal script is an installation procedure for the machine that is not
tied to a repository. WI-0364 already requests it: `install.sh` (POSIX sh) installs sdlc on a machine without a checkout and adds
`<home>/bin` to PATH with the marked startup-file block of WI-0331, so that `sdlc` works in any repository. This request therefore
depends on WI-0364: once the machine installation puts `sdlc` on PATH for every terminal, nothing needs a script that registers one
terminal.

The repository has no guidelines file (`sdlc guidelines show`: ".docs/repository-guidelines.md does not exist in the committed tree of
branch master"), so no scope clause is named. The request should still be accepted because it removes a duplicate entry point and the
documentation and tests that keep it alive.

## Required behavior

1. `scripts/init.mjs` no longer exists in the sdlc repository, a built bundle holds no `scripts/init.mjs`, and no sdlc command or script
   installs, requires or names `<home>/bin/init.mjs`.
2. A bound repository's init script (the copy of `scripts/init-template.mjs`) produces the PATH shell code itself, with the same result as
   today: `<home>/bin` is the first PATH entry, once, the binding and the installed bundle are checked first, and a failure prints nothing
   to evaluate. `eval "$(node scripts/init.mjs)"` and `. scripts/init.sh` in a bound repository keep working, also with a bundle that holds
   no `scripts/init.mjs`.
3. `scripts/install.mjs` (the default run and `--from-bundle`) no longer writes `<home>/bin/init.mjs`, and its help, steps and report no
   longer name it.
4. `sdlc migrate` no longer needs `<home>/bin/init.mjs` and no longer prints the `eval` line that runs it; it prints the PATH fix that
   `sdlc doctor` names. After WI-0364 that fix, wherever sdlc prints one, names the machine installation first.
5. Every message, help text and document that names `<home>/bin/init.mjs` or its `eval` line is changed to the remaining ways, and the
   row for `scripts/init.mjs` in `.docs/transition-scripts-to-sdlc-commands/recommendations.md` (and the inventory entry) records the
   removal.
6. The plan decides and states three open points:
   - whether the repository init script still has to put `sdlc` on the PATH of one terminal at all once WI-0364 is in place, or only
     installs the pinned bundle and sets the clone up (requirement 2 holds unless the plan drops the per-terminal registration);
   - what replaces `init.mjs --remove` (taking `<home>/bin` off the PATH of one terminal), or that it is dropped;
   - what happens to a `<home>/bin/init.mjs` that an earlier install left on a machine (left in place, removed by the installer, or
     removed by `sdlc uninstall`).

## Scope limits

- The repository init scripts stay: `scripts/init-template.mjs`, `scripts/init-sh-template.sh`, the `scripts/init.mjs` and
  `scripts/init.sh` that a bind commits, `--persist`, and the `init` check of `sdlc doctor`.
- A repository bound to an earlier bundle keeps working without a rebind: its committed init script runs the `scripts/init.mjs` of the
  bundle it pins, and that installed bundle is not changed. A bind to a new bundle refreshes the init script in the same commit, as today.
- No change to the shim, to `sdlc launch`, or to how a bundle is chosen.
- No new `sdlc` command for the PATH: a command found through PATH cannot put itself on it.
