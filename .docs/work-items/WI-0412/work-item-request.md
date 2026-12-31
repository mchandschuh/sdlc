---
title: "Add sdlc question watch in place of sdlc-questions.mjs"
priority: medium
authoredBy: repository owner
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0411
---


## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- `.claude/scripts/sdlc-questions.mjs` (WI-0200, 299 lines) "Polls the human-questions inbox of every repository registered
  on this machine, shows the open questions as one prioritized list, and records the operator's answers." The operator runs
  it as `node <sdlc>/.claude/scripts/sdlc-questions.mjs [--interval <seconds>]`.
- It was merged on 2026-12-29, after WI-0291 recommended commands over scripts. Its request was titled "Script to poll
  human-questions for human operator to monitor", and its plan forbade writes to `src/`.
- It is used in every repository sdlc is installed into, so it belongs in the `sdlc` CLI, beside `sdlc question list`,
  `show` and `answer`, which it already runs as child processes.
- An operator must know the path of the sdlc installation to start it; a command is found on `PATH`.

## Required behavior

- `sdlc question watch [--interval <seconds>]` does what the script does on master when this work item starts: the same
  repositories, the same order of the list, the same prompts, answers, output and exit statuses. The plan may choose another
  command name and records it.
- Its code is package code under `src/` and uses the question code of the package directly for the repository it runs in.
  The plan states how it reads a repository that is bound to another sdlc version, which the script does through that
  repository's shim.
- The script file is removed. `SKILL.md`, section "The operator script", describes the command, and the tests of WI-0200 run
  the command.
- The command has help in the form of the other `sdlc question` commands.

## Scope limits and choices for the plan

- No change to which questions are listed, to the answer format, or to how dispatch reacts to an answer.

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
