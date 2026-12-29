# Release methodology

## Purpose and status

This document says how sdlc is released, how a repository gets a released version, and which work items automate the rest.
It began as the strategy of WI-0159 and was revised on 2026-12-23 for the owner's later decisions: installed bundles instead
of a version store, automatic release and push (WI-0343), and configurable packaging, publishing and deploying (WI-0356 to
WI-0363).

- "Today" describes `master` at f3aec3f93 (2026-12-23). Work-item statuses were read there. "Push strategy", and what
  refers to it, also describes the release remote rule that WI-0172 added later.
- "Planned" names the work item that will change it. Nothing planned is available before its work item is complete.
- A work item that changes the release process updates this document in the same change.

## How sdlc is released today

- A person makes each release by hand: a commit on `master` that changes only the `version` of `package.json`, a tag
  `X.Y.Z` on that commit, and a push of both. The latest release commits are `Release 0.18.0`, `Release 0.19.0` and
  `Release 0.19.1`. The tag `0.18.0` is not on its release commit but on that commit's parent, whose `package.json` says
  `0.16.0`.
- No sdlc command makes, checks, packages or publishes a release, and nothing is pushed automatically.
- The agent guard refuses every push and every tag write by an agent.
- `pre-push` checks a release that is pushed from `main` or `master`; SKILL.md section 7 describes the check and the setting
  `sdlc.releasePolicy`. It allows one release for each push. It also refuses a push of the primary branch or a SemVer tag
  to any remote but the release remote ("Push strategy").
- `post-merge` prints a reminder of the manual steps.
- `sdlc --version` prints the `version` of the `package.json` beside the running CLI. It cannot tell a release from a later
  commit with the same `package.json` version. `sdlc version`, answered by the shim, prints the version, the bundle id and what
  chose the bundle, so it identifies the exact build.

## Release model

- A release is an annotated SemVer tag on a commit of the primary branch. For sdlc that branch is `master`. A merge, another
  branch or a lightweight tag is not a release.
- The tag is the bare version, `X.Y.Z`. It never moves and is never deleted or reused. A bad release is replaced by a newer one.
- The version is computed from completed work items, never chosen.
- Agents never create, move, delete or push a tag, and never release, publish or deploy.
- Until WI-0343 is complete, a person decides when to release, creates the release locally and pushes it.
- From WI-0343 on, a deterministic program, not an agent, releases and pushes by default. Releasing and pushing can each be turned
  off. This is the owner's decision of 2026-12-17 and replaces the earlier rule that a push always stays a manual step.
- One release is packaged once. Every destination and environment gets those same files.

## Tagging process

### When a release is made

Today: when a person decides to, after work items were completed and the gates pass.

Planned (WI-0343): when completed work items with a version impact are on the primary branch, its gates pass on the tip, and no
integration is running. Merges that land together can share a release. A merge without a version impact, such as a request or
a plan, makes none.

### How the version is chosen

For the tip `T` of the primary branch:

1. The baseline `B` is the highest annotated SemVer tag reachable from `T`. Lightweight tags and tags on commits outside the
   primary branch are never the baseline. For a repository without such a tag, WI-0340 plans a first baseline that is recorded
   once; until there is one, the release check refuses.
2. The completed set is every work item whose `work-item.json` is `complete` at `T` and is not `complete`, or does not exist, at `B`.
3. The impact is the highest `versionSuggestion.impact` in that set: `major`, then `minor`, then `revision`. A work item without an
   impact adds none.
4. The version is `B` raised by that impact: `major` gives `(X+1).0.0`, `minor` gives `X.(Y+1).0` and `revision` gives
   `X.Y.(Z+1)`. A `major` impact raises the major version also while it is `0`.
5. Without an impact there is no release.

A different computed version needs a changed `versionSuggestion`, made through the normal process before the release. The
computation has no override.

`pre-push` does not require the computed version in one case (WI-0387). While `B` is `0.Y.Z` and the impact is `major`, it does
not require `1.0.0`: it accepts a `package.json` version that is any `0.x` version from `0.(Y+1).0` on, or `1.0.0`, and requires
the annotated tag of that version. The version this rule computes there is still `1.0.0`.

### The release commit and the tag

1. The release commit is made on top of `T` and changes only the version. Planned: `sdlc release create` (WI-0217) writes the
   subject `chore(release): release X.Y.Z` and lists the completed work items with their impacts in the body; WI-0341 sets
   every version file a repository configures.
2. The annotated tag `X.Y.Z` on that commit has the message `Release X.Y.Z`, planned with the same list.

Planned: the branch and the tag change together or not at all, and only while the primary branch is still at `T`. A receipt
outside the release tree records the version, commit, tag, previous release, work items and evidence (WI-0341).

## Release gates

A commit is tagged only when every gate passes. Today a person checks them. Planned: `sdlc release check` runs R1 to R4 (WI-0216)
and `sdlc release create` runs them again, then R5 and R6 (WI-0217); each stops at the first failure and changes nothing.

| Gate | Check |
| --- | --- |
| R1 Primary branch | The checkout is on the primary branch, `HEAD` is its tip `T`, and there is no uncommitted change. |
| R2 Something to release | The completed set is not empty and has an impact. |
| R3 Records valid | `sdlc work-item validate` passes for every work item of the completed set that has an impact. Work items without one do not count toward the version and are not checked. |
| R4 Name free and increasing | No tag of that name exists, and the version is above every SemVer tag in the repository, reachable or not. |
| R5 Quality gates | `yarn install --frozen-lockfile`, `yarn typecheck`, `yarn build`, `yarn test` and the schema gate of SKILL.md section 8 pass in a clean temporary checkout of the release commit. |
| R6 Installable | That checkout lies outside the development checkout, installs and builds there, and its `bin/cli.js --version` prints exactly `X.Y.Z`. |

- WI-0340 adds, for any repository, gates for the version files and for a content check, and lets a repository set its own release
  gates in place of the commands of R5.
- R3 and old records: complete work items up to WI-0040 that name `main` as their merge target do not pass today's validation on
  `master`. R3 checks only what was completed since the baseline, and those records were complete before release 0.18.0,
  so a baseline of 0.18.0 or later leaves them out. They are history and are not rewritten.
- `pre-push` checks a release again when it is pushed, so one made by hand meets the same version rule, except in the one case
  that "How the version is chosen" names. WI-0218 lets one push carry several releases, each checked against its own previous
  release.

## Push strategy

This is the strategy for pushing a release today. Planned changes to who releases and pushes are under "Release model".

| Rule | Enforced by |
| --- | --- |
| A release pushes the primary branch and its SemVer release tags to the release remote. | `pre-push`: it refuses a push that updates `main`, `master` or a SemVer tag on another remote. |
| The release remote is `origin`, unless the clone's local Git configuration sets `sdlc.releaseRemote`. | `pre-push` |
| Only the operator pushes, by hand. | Neither: a hook cannot tell who pushes. |
| Agents never push. | The agent guard: it refuses every `git push` of an sdlc agent. `pre-push` does not. |
| Nothing pushes automatically: no sdlc command, script or hook pushes. | Neither: this is a process rule. |
| A push of the primary branch that releases work items carries its release tag. | `pre-push`, by its release checks (SKILL.md section 7), which also say what version and tag it requires. |
| `pre-push` runs these checks, the release remote rule included, for pushes made from a checkout of `main` or `master`. A push from a checkout of another branch is not checked for its remote, also when it updates the primary branch. | `pre-push`. For a push from another branch nothing checks the remote; SKILL.md section 7 says what `pre-push` still refuses there. |
| `git config --local sdlc.releasePolicy false` makes a clone skip these checks, the release remote rule included. | `pre-push` reads the setting. |

Both settings live in the clone's local Git configuration, so each clone sets its own, and nothing is committed:

```bash
git config --local sdlc.releaseRemote <name>   # the release remote of this clone, instead of origin
git config --local sdlc.releasePolicy false    # no primary-branch release checks in this clone
```

- The release remote is matched by remote name: the setting is compared with the name Git passes to the hook. For a push to
  a URL instead of a named remote Git passes the URL, so a primary-branch or SemVer-tag push to a URL is refused, unless the
  setting holds that URL.
- The rule is part of the `pre-push` check of every repository that runs it, not only sdlc's.
- A hook is a control of the clone. `git push --no-verify` skips `pre-push`, and a clone without the hook has none of these
  checks.

## Versions and installation

The bundles and bindings of WI-0278 to WI-0290 replaced the version store `~/.sdlc/versions/` and the pin `.sdlc/version.json` that
the first version of this document proposed. README.md describes them in full ("The installed model"). In short:

- **Several versions on one machine.** Each build is an installed, read-only bundle `<home>/<semVer>-<hash12>`. Any number coexist.
- **One version for each repository.** The committed `.sdlc/binding.json` names the bundle id and hash and its source. The `sdlc` shim,
  the Git hooks and the orchestrator run that bundle. A binding can name a local checkout instead (`sdlc bind --checkout`), and
  then they run whatever that checkout holds.
- **Worktrees.** The shim uses the nearest `.sdlc/binding.json`, so a worktree uses the binding committed on its own branch. A
  worktree cut before a rebind keeps the earlier bundle until its branch gets the new binding. The exception is a worktree
  of a branch cut before the repository's first binding, which has no binding file: the sdlc Git hooks do nothing there, and
  `sdlc` takes the binding of a directory above the worktree when one has it, and otherwise the bundle that `current.json`
  names, with a warning (under `SDLC_STRICT=1` it refuses instead).
- **Install and bind.** Today: `node <sdlc>/scripts/install.mjs --bind` builds the checkout's `HEAD`, or `sdlc bind <id>` binds an
  installed bundle. Neither requires that the commit is a release.
- **The sdlc repository** is bound to its own checkout (`sdlc bind --checkout`), never to a bundle: it and its worktrees run
  the code of its main checkout.

Planned:

- `sdlc install` sets up a repository from a release tag, `--latest-tag`, `--latest` or a bundle id (WI-0354), and `sdlc bind`
  and `scripts/install.mjs --bind` take the primary branch (WI-0353).
- Bundle archives install on any machine (WI-0355). A release carries `install.sh` and a single-file `sdlc` command (WI-0364).
- `sdlc update` updates a machine, and `sdlc install` uses release archives (WI-0365). A bound repository changes its version only
  when someone runs `sdlc install` or `sdlc bind` there.

`sdlc --version` keeps printing the package version. The build stamp planned in WI-0222 was withdrawn, because the bundle id
already identifies the build, so R6 needs no exception for build metadata.

## Packaging, publishing and deploying

All of this is planned. It works for any language and any repository. The contract is WI-0356, and its design document will be the
reference for the details.

- **Stages.** `release`, `package`, `publish` (for each destination) and `deploy` (for each environment), each made of named steps.
- **Hooks.** Every stage and step has `pre`, `action` and `post`, each an ordered list of shell commands with time limits and
  retries. A `post` command runs on `success`, `failure` or `always`.
- **Configuration** is committed under `.sdlc/release/`. In the usual case it is one short file. A stage that is not configured does
  not run. WI-0358 moves the release settings that WI-0340 puts in `.sdlc/config.json` there.
- **Environments** are named files on the primary branch, not branches. A release is deployed to one environment and then promoted to
  the next with the same files.
- **Receipts** record each destination and environment separately, so a retry covers only what is missing. A published version is
  never overwritten.
- **Credentials** come from the user's own logins and are never in configuration, logs or receipts.
- **Central management** of these settings for many repositories is allowed for in the design and is not planned as a work item.

## Who decides what

| Part | Today | Planned |
| --- | --- | --- |
| Version, tag name, release commit | the version rule, applied by a person | the version rule, applied by `sdlc release create` |
| When to release | a person | the release program, unless turned off (WI-0343) |
| When to push | a person, under `pre-push` | the release program, unless turned off, under `pre-push` (WI-0343) |
| Which remote | the release remote: `origin`, or the one the clone names, under `pre-push` ("Push strategy") | - |
| First publication to a destination | - | a person confirms it once (WI-0360) |
| Deploy to production | - | a person confirms it, by default (WI-0362, WI-0363) |

## Path forward

Each step names the one work item that implements it. The order respects every `dependsOn`.

| # | Step | Work item | Status | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Push strategy and the release remote rule | WI-0172 | planned | WI-0159 |
| 2 | sdlc builds from any directory | WI-0278 | complete | - |
| 3 | `sdlc release check`: version rule, R1 to R4 | WI-0216 | planned | WI-0159 |
| 4 | `sdlc release create`: R5, R6, commit and tag | WI-0217 | planned | WI-0159, WI-0216 |
| 5 | `pre-push` checks several releases in one push | WI-0218 | planned | WI-0159, WI-0172, WI-0216, WI-0217 |
| 6 | Release check in any repository, first baseline | WI-0340 | planned | WI-0216, WI-0338 |
| 7 | Release creation in any repository, receipt and recovery | WI-0341 | request | WI-0217, WI-0340 |
| 8 | Primary branch at bind and install | WI-0353 | request | WI-0338 |
| 9 | `sdlc install` | WI-0354 | request | WI-0331, WI-0353 |
| 10 | Portable bundle archive | WI-0355 | request | - |
| 11 | Stage contract | WI-0356 | request | WI-0159 |
| 12 | Stage runner | WI-0357 | request | WI-0356 |
| 13 | Release configuration commands | WI-0358 | request | WI-0357, WI-0340 |
| 14 | Package stage and `sdlc release deliver` | WI-0359 | request | WI-0357, WI-0341 |
| 15 | Automatic release and push | WI-0343 | request | WI-0172, WI-0218, WI-0340, WI-0341, WI-0357, WI-0359 |
| 16 | Publish stage | WI-0360 | request | WI-0359 |
| 17 | GitHub Releases destination | WI-0361 | request | WI-0360 |
| 18 | Installer files | WI-0364 | request | WI-0355, WI-0354 |
| 19 | sdlc releases itself on merge | WI-0366 | request | WI-0358, WI-0361, WI-0364, WI-0343 |
| 20 | Deploy stage and environments | WI-0362 | request | WI-0359 |
| 21 | Promotion and rollback | WI-0363 | request | WI-0362 |
| 22 | `sdlc update` and archive installs | WI-0365 | request | WI-0361, WI-0364, WI-0354 |

- Steps that do not depend on each other can run at the same time. Steps 20 to 22 are not needed for sdlc's own automatic release.
- WI-0338 (the primary-branch resolver) is active. WI-0331 (`sdlc launch`) is complete.
- Step 2 was filed as WI-0215, which is withdrawn: WI-0278 removed the `file:../nodejs-common` dependency.
- Related: WI-0344 proves an adopted bundle from a clean installation, with upgrade and rollback. WI-0346, separate identities for
  agents and controllers, comes before any unattended production deploy.
- WI-0219 to WI-0223, the later steps of the first version of this document, are withdrawn. The bundles and bindings above replaced
  them.

## Evidence limits

The account of today was checked against the source, the README, the work-item records and the commit history at the commit named
above. The planned parts are a design: each is proven only when its work item is complete.
