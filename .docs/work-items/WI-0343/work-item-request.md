---
title: Release automatically and push each release to its Git remote, with configurable checks that can block it
priority: urgent
authoredBy: sdlc-claude-entry (owner's request and roadmap of 2026-12-17)
fromRepository: vector
dependsOn:
  - WI-0172
  - WI-0218
  - WI-0340
  - WI-0341
  - WI-0357
  - WI-0359
---

Roadmap item S06 of Vector's intake roadmap, changed by the owner's request. Replaces the draft `vector-automatic-release-push`, which was never queued.

## Observed need

The owner asked to automate GitHub pushes and to let users "configure their own release time checks that can block a release (this can later support human authorized releases only, but for now, let's automate by default)" (2026-12-17). WI-0217 releases locally and by hand, and WI-0172 plans that "nothing pushes automatically".

**Where this differs from the roadmap.** The roadmap keeps releases human-driven at first and wants S09 (separate identities for agents and controllers) before automated publication. The owner's decision comes first, so S09 is not a prerequisite here. Until S09 exists, a release gate runs code an agent wrote under the user's own identity and credentials. The documentation states this plainly.

## Required behavior

**Release**

- A deterministic program beside the merge train releases when completed work items with an impact are on the primary branch, the primary gates pass on its tip and no integration is running. It uses the code of S03 and S04.
- It is its own authorized role. No agent can start it, release, tag or push, and a forged agent report cannot trigger it. It refuses stale gate results and changed content.

**Checks**

- Checks are `pre` invocations of the `create` and `push` steps of the `release` stage, configured under `.sdlc/release/` as WI-0356 defines and run by the stage runner of WI-0357. Each runs in a temporary checkout of the release commit and receives a versioned JSON description of the release.
- Anything but exit status 0 blocks the release, including a timeout. Before creation nothing is left behind; before the push the local release stays unpushed. The user gets a question with the check's output. It is tried again when the branch or the configuration changes, or the user asks.
- Results are an extensible set, so "waiting for a person" can be added later.

**Push**

- Push exactly the release commit to the primary branch, and its tag, both or neither, to the release remote of WI-0172. The pre-push hook must judge that commit: `prePush` in `scripts/git_hooks.mjs` falls back to `HEAD` when the pushed ref is not the local branch.
- Every hook runs. No force, no `--no-verify`, no automatic merge with a remote that is ahead.
- Use the user's own Git login. Never ask for, store or print a credential; fail at once when a prompt would appear.
- Retry network failures within limits. After an interruption continue with the unpushed release instead of making another. Push several releases in order.

**After a release**

- The stage runner also runs the `post` invocations of the `release` stage, with the conditions WI-0356 defines, before delivery
  starts. They run too when pushing is turned off. A failed one is reported and does not undo the release. WI-0368 uses this to
  rebuild the sdlc checkout.

**Delivery**

- After a successful push it starts `sdlc release deliver` (WI-0359) for that release when the repository configures later stages. A failed delivery does not undo or repeat the release or its push.

**Defaults and control**

- On by default. Without a remote, release locally. Separate settings turn off releasing and pushing; `pause` and `resume` accept it as a stage; a preview shows what would be released.
- Before the first automatic push of a repository, also after an upgrade of sdlc, state the remote, the commits to be published and how to turn it off.
- Every release, check, push, failure and retry is logged. Update the release methodology and SKILL.md, which say that only the operator pushes.

Tests use temporary repositories and a local bare remote for: success; a block and a timeout at each point; a remote that is ahead; a lost and restored connection; an interruption between tag and push; a moving branch; a login prompt; and each setting off.

Depends on: S03, S04, WI-0172, WI-0218, WI-0357, WI-0359.

## Scope limits

This item itself pushes the branch and tag only; GitHub Releases are WI-0361. No approval by a person yet. This work item pushes nothing from a real repository.
