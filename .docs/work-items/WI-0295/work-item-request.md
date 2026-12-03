---
title: "[installer] Define how the sdlc repository itself is developed with an installed sdlc: a bound bundle against a moving master"
priority: medium
authoredBy: sdlc-claude-entry WI-0283
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository while dispatching the [installer] series (WI-0278 to WI-0290), when WI-0283 (configuration layering v2) was ready to integrate.

WI-0283 removes `.claude/sdlc-orchestrator.json` and moves this repository's caps, models, advisor and `commitTrailer` into the per-user repository file `<sdlc home>/repositories/<slug>-<id8>/config.json`. That file is created per user, and nothing in the series creates it. It had to be written by hand (`sdlc-e02131d8` for this repository) before WI-0283 could merge without dropping this repository to neutral caps and an empty merge trailer.

The cause is structural. The series installs one immutable bundle per version (`~/.sdlc/<semVer>-<hash12>/`) and binds each repository to one of them (WI-0278 to WI-0284, WI-0287). The sdlc repository is different: its master moves with every merged work item, and the sdlc agents are developing the tool they run on. WI-0287 states the non-negotiable goal that nothing at runtime references the sdlc source checkout, and that the installer, shim and hooks never modify the sdlc repository itself. Neither the requests of the series nor WI-0159 (release tagging) say what the sdlc repository is bound to between releases, who builds a bundle of a master tip, or who creates the per-user repository file for it.

Open consequences observed or foreseeable:
- This repository's launch, hooks and agents would run an installed bundle that is older than the master that integrators merge into, so a fix merged to the scripts does not take effect until someone installs again.
- The per-user repository file for this repository does not exist after WI-0283 merges unless the user writes it by hand.
- `.claude/agents` of this checkout is linked from `~/.claude/agents` today (WI-0284 refuses a bundle launch while that link points into a checkout).
- `STATE primary-gates-verify`, the merge train and the integrators rebuild the main checkout with `yarn build` after each merge, which a bundle-bound sdlc never reads.

## Required behavior

Decide and implement one defined way to operate the sdlc repository against the installed model. The request names the outcomes, not the mechanism. The planner must compare at least these options and record the choice in its Decisions section:
1. **Release per merge.** Each merge of a work item to master builds a bundle, tags it and installs and binds the sdlc repository to it, as part of the integrator's or the merge train's post-merge steps.
2. **Development binding.** The sdlc repository is bound to a development mode that runs the source checkout through the same shim, the `--link-source` layout that WI-0287 keeps as the rollback, for sdlc development only.
3. **Rebuild on demand.** A bundle of the current master tip is built and installed when the bound bundle is older than master, at launch or by one command.

Whichever is chosen, it must:
- Make the sdlc repository's own agents, hooks, orchestrator scripts and CLI run the code of the master they merge into within a stated, small delay, and state the delay.
- Create the per-user repository file for a repository from its existing configuration (for this repository, the caps, planner and advisor models, `commitTrailer`, `stewardEvery` and `staleLock` that the deleted `.claude/sdlc-orchestrator.json` carried) as part of `bind` or `install`, so that no hand-written file is needed. It must never overwrite an existing per-user file, and it must name the file it wrote.
- Report, in `sdlc doctor` or the dispatcher's startup, when the bundle the sdlc repository is bound to is older than its primary branch, in one line.
- Keep every behavior of WI-0278 to WI-0290 for repositories other than sdlc itself.
- Take its tagging and release naming from WI-0159 and not decide them here.
- Describe the sdlc development operations in SKILL.md and README.md, with the exact steps an sdlc developer runs after a merge, and say what an agent running inside the sdlc repository may and may not rebuild.

## Scope limits

- Do not change the shim, the bundle format, the binding schema or the configuration layers (WI-0279 to WI-0283); this request decides how the sdlc repository uses them.
- Do not decide the release tagging strategy, the version numbers or the CI archive format (WI-0159, WI-0289).
- Do not edit the installer series requests or plans. If the chosen option conflicts with a planned requirement of WI-0285 to WI-0290, the planner records the conflict and files amendments.
- It must not touch the user's real `~/.sdlc` or `~/.claude` in its tests; tests use a temporary HOME and SDLC_HOME.
- Depends on WI-0283 (configuration layering), WI-0284 (bundle launch) and WI-0287 (install and bind) being merged or planned. If any is not yet on master, the planner uses `dependsOn` only for those already complete and records the others as ordering notes.
