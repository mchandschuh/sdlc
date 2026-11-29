---
title: "BUG: agent gates validate a context branch's records with the main checkout's schemas"
priority: high
---

## Observed need

Repository: sdlc. Observed while planning WI-0187 ("BUG: pre-commit validates a branch's records with the main
checkout's schemas ...") on 2026-11-29, planning commit 7187ab5 on WI-0187-planning.

`sdlc` on PATH is the main checkout's CLI (`/home/michael/.local/bin/sdlc` resolves to
`/home/michael/src/github/sdlc/bin/cli.js`). That CLI resolves schemas from its own package, the main checkout's
`schemas/`. Several agent gates run `sdlc work-item validate --work-item <ID> --json` inside a context worktree:

- .claude/agents/sdlc-integrator.md, stage integrate step 4: "`sdlc work-item validate --work-item <ID> --json`".
- .claude/agents/sdlc-reviewer.md, review criteria: "and so does `sdlc work-item validate --work-item <ID> --json`".
- .claude/agents/sdlc-implementer.md line 158, the same command.

For a work item whose records follow a schema it changes, that gate checks them against the primary branch's
schemas. Reproduced in the WI-0109 worktree (2c022a3, review record staged):
`node /home/michael/src/github/sdlc/bin/cli.js work-item validate --work-item WI-0109 --json` exits 1 with
"/result [required] must have required property 'reproducibility'" and "Lifecycle status complete requires
/result/reproducibility in sdlc-task-review/v1/sdlc-task-review.schema.json". The branch's own
`node ./bin/cli.js work-item validate --work-item WI-0109 --json` exits 0.

WI-0187 fixes the pre-commit hook only, as its request's scope limits require. After it lands, WI-0109 can commit
its records, but the integrator's gate still refuses it, and so will the gate for WI-0180.

## Required behavior

- The work-item validation that an agent gate runs in a context worktree checks the records against the schemas
  of that worktree's tree, not the main checkout's schemas. A record that conforms to them passes the gate,
  even when the primary branch's schemas would reject it.
- A record that does not conform to them still fails the gate with the findings printed today.
- The agent definitions name the command that does this, and every gate that names `sdlc work-item validate`
  in a context worktree uses it.

## Scope limits

- Do not change the pre-commit hook. WI-0187 owns it.
- No check is removed, skipped or made optional.
- Do not change the records of WI-0109 or WI-0180.
