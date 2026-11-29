---
title: Describe the two installed Git hook wrapper forms in .cline/README.md
priority: low
---

Update the .cline/README.md description of installed Git hook wrappers to the two wrapper forms that WI-0088 introduced, and say where a hook that does work must be registered.

## Observed need

WI-0088 (perf(hooks): stop starting Node for no-op Git hooks) changed `scripts/install.mjs --hooks` so that only pre-commit, pre-push, and post-merge get a managed block that calls the dispatcher (`node "<installer directory>/git_hooks.mjs" dispatch "<hook>" "$@"`). The 25 other hooks of `ALL_GIT_HOOKS` get a managed block that reads its stdin to the end and starts no Node process. The set of dispatching hooks is the new export `DISPATCHING_GIT_HOOKS` in scripts/git_hooks.mjs.

.cline/README.md still says: "Installed hooks are uniform thin wrappers that pass the hook name, original arguments, and inherited stdin to the dispatcher." That is no longer true. WI-0088 declared .cline/README.md a non-goal and named this sentence as a follow-up (WI-0088 work-item.json non-goal `guidance-documents`; WI-0088-20000000 implementation result limitations; WI-0088-30000000 review finding FIND-002).

A second consequence is not documented anywhere: a handler in scripts/git_hooks.mjs that starts doing work (for example post-checkout) never runs from an installed hook unless its hook is also added to `DISPATCHING_GIT_HOOKS` and the hooks are re-installed. No test ties the handlers that do work to that list. Repositories whose hooks an earlier installer wrote keep calling the dispatcher for every hook until `node ./scripts/install.mjs --hooks` is run again.

## Request

- Replace the uniform-wrapper sentence in .cline/README.md with the two forms: the dispatching block for the hooks in `DISPATCHING_GIT_HOOKS` and the no-op block, which reads stdin and starts no Node process, for every other hook in `ALL_GIT_HOOKS`.
- State that giving a hook a handler that does work requires adding it to `DISPATCHING_GIT_HOOKS` and re-running `node ./scripts/install.mjs --hooks`, and that re-installation is also what upgrades hooks written by an earlier installer.
- Keep the change to documentation; do not change the installer, the dispatcher, or the tests.
