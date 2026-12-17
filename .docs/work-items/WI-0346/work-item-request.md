---
title: Run agents and controllers under separate, enforced identities
priority: medium
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
---


Roadmap item S09 of Vector's intake roadmap. Needed before unattended repository work there (V19).

## Observed need

Agents, their tests and the programs that merge and release run as the same user. Hooks, command parsing and instructions reduce mistakes, but do not contain code an agent wrote. This matters more once releases and pushes are automatic (S06).

## Required behavior

- Implement the controller boundary that `.docs/agentic-sandboxing-phases.md` describes, phase 5. Keep the hook layer.
- Agents and tests run in disposable workspaces with limited processor, memory, processes and time. They return a patch and results, and cannot change shared refs, controller files, policy, credentials or other workspaces.
- The controller checks the patch scope and runs the required tests itself before it merges. Work authors cannot approve or release their own result.
- Prove each denial with hooks disabled: files, environment, network, credentials, sockets and child processes. Each fails for the intended reason while a permitted action succeeds. A withdrawn permission stops working.
- On a host that cannot enforce this, unattended execution is refused.

Extends WI-0168 (active) and the sandbox phases. Related: WI-0271, WI-0327 and WI-0335 (planned), WI-0320 and WI-0321 (active).

**Question for the owner before planning:** a note from an earlier Vector session says container sandboxing is deferred until intake runs. This item is independent of milestones M1 to M5 and can wait for that.

## Scope limits

No second command parser.
