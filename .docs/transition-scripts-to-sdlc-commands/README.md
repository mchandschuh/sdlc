# Transition of the scripts to sdlc commands: review and recommendations

These documents are the result of WI-0291. They review every script of the repository and recommend, per script, whether it
belongs in the `sdlc` CLI, in an `sdlc-dev` CLI, or stays as it is. They recommend only: no script, command, schema, hook,
agent definition or test was changed, no `sdlc-dev` CLI exists, and no work-item draft was written (WI-0292 prepares drafts
from these documents).

| Document | What it holds |
| --- | --- |
| `inventory.md` | The inventory: one entry for each of the 20 script files, with what it does and how it is run or what runs it. |
| `recommendations.md` | The table of recommendations, one row for each inventoried script, with the rule's application, the state script's subcommand names, the dependency order, and the constraints that every step shares. |
| `README.md` | This file: the rule, the meaning of each destination, the findings and the open decisions. |

## Today and the request

The repository has 20 script files outside `src/` and `tests/` (2 under `bin/`, 8 under `scripts/`, 1 under
`.claude/hooks/`, 9 under `.claude/scripts/`). Most of them are the orchestrator: the scripts that dispatch agents, hold
their state, file requests and merge work items, which agents and the dispatcher call by script path. The request asks that
scripts like these should really be the `sdlc` or `sdlc-dev` CLI, and gives the definition of the two.

## The rule

The destinations follow the request's definition:

- **`sdlc`**: commands used in software automation as well as work-item management. They are used in any repository bound
  to sdlc, are part of the installed bundle, and run through the shim as `sdlc <command>`.
- **`sdlc-dev`**: commands that are only for the development of the sdlc repository.
- **`no change`**: the file stays as it is in this plan, because no command can or should replace it. This covers a file
  that must run before or without the CLI (the installer, the bootstrap template, the shim, the path initialiser, the
  bundle builder), the CLI itself and its internal launcher, a library module with no command-line entry (there is no
  command to propose for it), and a file of a layout that is being retired. The reason is stated in each row.

`install.mjs` cannot be an `sdlc` command: it runs to install sdlc onto a local machine's repository, before any
`sdlc` exists there. Its row is `no change`.

## Result

| Destination | Rows | Scripts |
| --- | --- | --- |
| `sdlc` | 10 | `git_hooks.mjs`, `launch.mjs`, `sdlc-agent-guard.mjs`, `sdlc-dispatch-preview.mjs`, `sdlc-dispatch-watch.mjs`, `sdlc-merge-train.mjs`, `sdlc-orchestrator-state.mjs`, `sdlc-request-filer.mjs`, `sdlc-run-usage.mjs`, `sdlc-status.mjs` |
| `sdlc-dev` | 0 | none (see below) |
| `no change` | 10 | `cli.js`, `schema-validate.js`, `bootstrap-template.mjs`, `build-bundle.mjs`, `init.mjs`, `install.mjs`, `repository-entry.mjs`, `sdlc-shim.mjs`, `sdlc-configuration.mjs`, `sdlc-orchestrator-lib.mjs` |

- **Every `sdlc` script is orchestrator or hook automation.** Seven of the ten are orchestrator scripts proposed as one new
  group, `sdlc orchestrator <name>` (the state script becomes about 40 subcommands, listed in `recommendations.md`);
  `launch.mjs` is proposed as the top-level `sdlc launch`; `git_hooks.mjs` backs the four `sdlc hook` commands that already
  exist; and the classification of `sdlc-dispatch-preview.mjs` already is `sdlc work-item dispatch agents`.
- **No whole script is development-only.** The files that look it (`build-bundle.mjs`, `install.mjs`,
  `schema-validate.js`) are also reached on consumers' machines: a committed bootstrap script runs the first two by path in a
  fresh clone before any CLI exists, and the CLI's validation uses the third as its fallback. That is why `sdlc-dev` has no
  row, and it is a result of the review, not an omission; the optional wrapper below would give it its first commands.

## Findings outside the scope of these documents

These were observed while reviewing; none is acted on here.

1. `SKILL.md` section 5 still calls `sdlc-dispatch-preview.mjs` "the interim classifier"; the script's own header says it is
   an adapter over `sdlc work-item dispatch agents`.
2. `repository-entry.mjs` and `src/core/repository-bind.ts` list `sdlc-run-usage.mjs` among the six entry targets, but that
   file is a library with no command-line entry, so a committed copy would load it and do nothing.
3. The header of `sdlc-orchestrator-lib.mjs` names the agent guard as a consumer, but the guard imports only
   `sdlc-configuration.mjs`.
4. The compiled CLI loads `sdlc-configuration.mjs` and `sdlc-orchestrator-lib.mjs` from `.claude/scripts/` at run time
   (`src/core/configuration.ts`, `src/core/work-item-dispatch-agents.ts`), and the adapter loads `dist/` in the other
   direction: package code and the script directory depend on each other.
5. The header of `sdlc-dispatch-preview.mjs` names the state-script subcommands `planning-overlap` and `scope-request`; the state
   script has `overlap`, `scope-request` and `scope-check` (it has no `planning-overlap`).
6. Some code is duplicated on purpose because a file must run alone: `install.mjs` repeats the repository identity
   computation of `src/core/repository-identity.ts`, and `git_hooks.mjs` repeats the request-title rule of
   `src/core/work-item-request.ts`; both say so in comments. A port must keep or replace that property deliberately.

## Open decisions for the human operator

These are questions the review cannot settle; none is a work-item draft.

1. **The group name.** `recommendations.md` proposes `sdlc orchestrator <name>` for the orchestrator scripts. Another name,
   or placing some under `sdlc work-item`, changes only the command-name column.
2. **An optional `sdlc-dev` wrapper.** Whether to add `sdlc-dev` commands in front of `install.mjs`, `build-bundle.mjs` and
   the validator launcher for use inside the sdlc checkout only, leaving the files in place for the consumers' flows
   that need them.
3. **The guard through the shim.** Whether to move the agent guard (it runs before every tool call) to `sdlc orchestrator
   guard` once the per-call cost of the shim's bundle verification has been measured, or to keep it as a file.
4. **The legacy layout.** Whether and when to drop the `--link-source` layout, the committed entry scripts and the checkout
   mode of `launch.mjs`, which several rows treat as retiring.
