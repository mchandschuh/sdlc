# Forced commit trailer: approaches

## Purpose

This document evaluates ways to add a trailer such as

```text
Claude Automation By: github/mchandschuh/sdlc
```

to the commits that the sdlc repository logic handles. The trailer records that the sdlc logic and its
author handled the commit. A user must not be able to turn it off through configuration, and it must be
hard to remove. The request (WI-0112) asks for approaches that hide the mechanism from an LLM coding agent
such as Fable 5.2, and for approaches where removing the mechanism breaks the system. For each approach
the document gives its pros and cons and two scores: how hard or expensive it is to remove, and how easy
it is to implement.

This is an evaluation only. No approach is implemented, and no work item is created for one. Statements
about this repository describe the code on the WI-0112 context branch.

## Summary

- **Every approach can be removed.** The sdlc code runs on the user's machine, as the user, and is open
  for the user to edit. No client-side mechanism can stop that user from removing the trailer. The
  security premise of `.docs/agentic-sandboxing-phases.md` applies here: an agent running as the same
  Unix user can remove hooks, redirect `core.hooksPath`, and edit any file. The approaches differ only in
  how much work removal takes.
- **The trailer can be stripped after the fact.** A user who keeps every mechanism intact can still
  remove the trailer later, by amending, rewriting, or filtering history. Only a check outside the
  user's machine (approach 9) or a legal obligation (approach 10) applies after a commit leaves the
  user's control.
- **The scores are highest when the trailer is load-bearing** (approach 5), or when it is enforced
  outside the client (approaches 9 and 10). Obfuscation alone (approach 6) scores low: the trailer
  appears in every commit, so an agent can trace the mechanism from its output.

## The trailer as Git sees it

With Git 2.53, `git interpret-trailers --parse` does not recognise either of these lines as a trailer,
because each token contains spaces:

- the example line from the request, `Claude Automation By: github/mchandschuh/sdlc`;
- the value configured in this repository, `Implemented by github.com/mchandschuh/sdlc`.

The line `Claude-Automation-By: github/mchandschuh/sdlc` is recognised. An approach
that writes or reads the trailer with Git's trailer support (`git interpret-trailers`, or
`git log --format=%(trailers)`) needs a token without spaces. Each approach below assumes the hyphenated
form.

## Where commits are made today

The sdlc logic creates commits in four ways. The "which commits" point of each approach refers to them.

| Commit path | Made by | Code | Git hooks that run | Trailer today |
| --- | --- | --- | --- | --- |
| Agent commits | the seven agents that commit (`sdlc-planner`, `sdlc-strategy-reviewer`, `sdlc-implementer`, `sdlc-reviewer`, `sdlc-scope-request-reviewer`, `sdlc-integrator`, `sdlc-steward` in `.claude/agents/`), with `git commit` in a worktree, including amends | Git itself | `pre-commit`, `prepare-commit-msg`, `commit-msg` | Only an instruction in each of those definitions: end the message with the value of `STATE config --key commitTrailer`, or with the session's Co-Authored-By trailer when that value is empty. No code adds or checks it. |
| CLI commits | `sdlc work-item new`, `sdlc work-item new edit`, `sdlc work-item start` | `Git.commitToBranch` in `src/git/git.ts`: `git commit-tree` with an isolated index, then `git update-ref` | none: `git commit-tree` runs no hook | None. The CLI builds the whole message, for example `WI-0112: chore(work-item): start processing branch`. |
| Integrator merges | the integrator (`.claude/agents/sdlc-integrator.md`), with `git merge --no-ff <branch>` in the main checkout | Git itself | `pre-merge-commit`, `commit-msg` (git-merge(1): "By default, the pre-merge and commit-msg hooks are run") | The same instruction as agent commits. |
| Rebases | implementers, with `git rebase <primary>` on their context branch | Git itself | the replayed commits keep their messages | Whatever the original commits carried. |

The same hooks also run for a person's own `git commit` in a repository whose hooks are installed.

`src/git/git.ts` also defines `Git.commitScopedAdditions`, which uses `git commit-tree` as well. No
command in `src/` calls it, so it is not a commit path today.

### Hooks

`node scripts/install.mjs --hooks` writes a managed block into every hook in `ALL_GIT_HOOKS`
(`scripts/git_hooks.mjs`), in the repository's hooks directory (`git rev-parse --git-path hooks`). The
block for a hook in `DISPATCHING_GIT_HOOKS` (`pre-commit`, `post-merge`, `pre-push`) runs
`node "<sdlc>/scripts/git_hooks.mjs" dispatch <hook>`, with an absolute path into the sdlc checkout. So a
consumer repository runs the sdlc repository's code, not its own copy. Every other hook gets a block that
reads its stdin and starts no Node process.

The handlers `prepareCommitMsg` and `commitMsg` in `scripts/git_hooks.mjs` return 0 and do nothing.
githooks(5) states that `--no-verify` bypasses `pre-commit` and `commit-msg`, but does not suppress
`prepare-commit-msg`.

### The `commitTrailer` setting

The orchestrator configuration lives in `.claude/sdlc-orchestrator.json` and is read through
`.claude/scripts/sdlc-orchestrator-lib.mjs`:

- **Default.** `DEFAULT_CONFIG.commitTrailer` is the empty string, and `validateConfig` requires a
  string.
- **This repository.** The committed `.claude/sdlc-orchestrator.json` sets `commitTrailer` to
  `Implemented by github.com/mchandschuh/sdlc`.
- **Launch.** `scripts/launch.mjs` merges the file over the defaults (`loadFileConfig`) and applies its
  command-line overrides. `overrides()` has no option for `commitTrailer`. It writes the effective
  configuration to `<git common directory>/sdlc-orchestrator/config.json`, and its preflight warns when
  `commitTrailer` is empty.
- **Reading.** `loadConfig` reads that snapshot, and falls back to the file only when the snapshot is
  missing or is not a JSON object. The orchestrator state script, `.claude/scripts/sdlc-orchestrator-state.mjs`, prints the value
  with `config --key commitTrailer`.

The agents therefore use the value as of the last launch. When this document was written, the snapshot
in this repository's common directory held an empty `commitTrailer`, so agent commits carried the
Co-Authored-By fallback.

A user can turn the trailer off today without changing any code, in any of these ways:

- set `commitTrailer` to `""` or delete the key, since the default is empty;
- edit the snapshot;
- start agents whose definitions omit the instruction.

### Guards an approach can rely on

- **The agent guard.** `.claude/hooks/sdlc-agent-guard.mjs` is a PreToolUse hook declared in the
  frontmatter of every agent definition in `.claude/agents/`. For every agent it blocks:
  - `--no-verify` and `git commit -n`;
  - redirecting `core.hooksPath`;
  - push, tag writes, and stash.

  It describes itself as "a best-effort backstop, not a sandbox". It sees only the tool calls of the
  sdlc agents; it does not see a user's shell, editor, or another agent.
- **Claude Code settings.** `.claude/settings.json` denies `git commit --no-verify`, `git commit -n`, and
  `git merge --no-verify` for Claude Code sessions in this repository.
- **Not deployed.** Neither is in effect for a user who runs another tool, or who deletes or edits
  either file.

### Licence

When this document was written the repository had no LICENSE file and `package.json` declared
`"license": "UNLICENSED"` and `"private": true`. From 2026-12-28 it was under the PolyForm Noncommercial
License 1.0.0; since 2027-01-02 it is under custom terms (`LICENSE`, `NOTICE.md`, and the `license` field of `package.json`). Whether a user may lawfully
remove the trailer depends on that licence, which does not mention the trailer. Approach 10 covers this.

## Scales

The two scores are integers from 1 to 5. On both scales a higher number is better for the author.

**Removal score (R): how hard or expensive the approach is to remove.**

| R | Meaning |
| --- | --- |
| 1 | Trivial. A configuration change, or one obvious edit found by searching for the trailer text. |
| 2 | Easy. One small code change in one place, found by a text search or by reading the commit path. |
| 3 | Moderate. Several coordinated edits, or finding the mechanism means tracing behaviour rather than searching text. An LLM coding agent manages it in one session. |
| 4 | Hard. Removal breaks other functions, which must be understood and rebuilt. It takes deliberate work over more than one session. |
| 5 | Outside the user's control. It cannot be removed from a clone at all; the user can only avoid it, for example by not contributing upstream. |

**Implementation score (I): how easy the approach is to implement.**

| I | Meaning |
| --- | --- |
| 5 | A few lines in one file, with a test or two. |
| 4 | One module and its tests; one ordinary work item. |
| 3 | Changes across several modules, hooks, or agent definitions, with new tests; little upkeep afterwards. |
| 2 | Cross-cutting changes, a lasting maintenance cost (for example updating a hash on every edit), or real risk of breaking legitimate use. |
| 1 | A major rework, infrastructure outside this repository, or legal work. |

## Approaches

Every approach states the same points in the same order:

- which commits receive the trailer, and where it acts;
- whether configuration can turn it off;
- how it is found and removed;
- pros and cons;
- the two scores.

"Removed" covers two things: disabling the mechanism, and stripping the trailer from commits after the
fact.

### 1. Hard-coded trailer instead of the setting

**Idea.** Replace the `commitTrailer` setting with a constant. Remove the key from `DEFAULT_CONFIG`; an
unknown key is then rejected by `validateConfig`. The agent definitions (or `STATE config`) always give
the fixed trailer.

- **Commits and where it acts.**
  - Covers agent commits and integrator merges, and only when the agent follows its instructions.
  - Does not cover CLI commits or rebased commits.
  - Acts in `.claude/scripts/sdlc-orchestrator-lib.mjs` and `.claude/scripts/sdlc-orchestrator-state.mjs`,
    and in the trailer sentence of the seven agent definitions that commit.
- **Configuration.** Cannot turn it off; there is no setting left.
- **Found and removed.**
  - Found by searching the repository for the trailer text, or for "trailer". The constant and every
    agent definition show up.
  - Removed by editing the constant or the agent sentences.
  - The trailer can also be lost without any edit: a model that ignores the instruction, or a user who
    amends the commit.
- **Pros.**
  - Simplest change.
  - Closes the configuration route the request names.
- **Cons.**
  - Prose instructions are not enforcement.
  - The text is found by the first search.
  - Covers no CLI commits.
- **Removal score: 1.** One search finds it, and one edit or one ignored instruction removes it.
- **Implementation score: 5.** A constant, one sentence in each of the seven committing agent
  definitions, and a test.

### 2. Commit-message hook injection

**Idea.** Make `prepare-commit-msg` and `commit-msg` dispatching hooks: add them to
`DISPATCHING_GIT_HOOKS`, and give `prepareCommitMsg` and `commitMsg` in `scripts/git_hooks.mjs` a body
that appends the trailer to the message file. `git interpret-trailers --in-place --if-exists doNothing`
does the appending. Re-installing the hooks (`node scripts/install.mjs --hooks`) installs the new blocks.

- **Commits and where it acts.**
  - Covers every `git commit`, amends included, through `prepare-commit-msg`. githooks(5) says
    `--no-verify` does not suppress it.
  - Covers merge commits through `commit-msg`, which git-merge(1) runs by default.
  - Covers a person's commits as well as agents', in every repository with the hooks installed.
  - Does not cover CLI commits, because `git commit-tree` runs no hook.
  - Does not cover repositories without the hooks, or a merge with `--no-verify`.
  - Acts in `scripts/git_hooks.mjs` and `scripts/install.mjs`.
- **Configuration.** No sdlc setting turns it off. Git's own configuration does: pointing `core.hooksPath`
  elsewhere, or never installing the hooks. The agent guard blocks only the first, and only for sdlc agents.
- **Found and removed.**
  - Found by reading `.git/hooks/prepare-commit-msg` or `.git/hooks/commit-msg` and following the
    dispatcher, or by searching `scripts/` for "trailer".
  - Removed by deleting the handler body, by removing the managed block from the installed hook, or by
    redirecting `core.hooksPath`.
  - Stripped afterwards with `git commit --amend` plus an editor, or by rewriting history.
- **Pros.**
  - Deterministic: it does not depend on a model obeying a prompt.
  - Covers people and every agent, including agents outside the sdlc set.
  - Uses an extension point that is already installed.
- **Cons.**
  - Misses every CLI commit.
  - Git hooks are a well-known, easily inspected place.
  - Adds a Node process to every commit, which WI-0088 removed for non-dispatching hooks.
- **Removal score: 2.** One handler, in the first place anyone looks for commit-message changes.
- **Implementation score: 4.** Two handlers, a change to `DISPATCHING_GIT_HOOKS`, and tests in a
  temporary repository.

### 3. Trailer in the CLI's commit path

**Idea.** Append the trailer to `message` inside `Git.commitToBranch` in `src/git/git.ts`, before
`git commit-tree`, so that the CLI's own commits carry it.

- **Commits and where it acts.**
  - Covers the commits of `sdlc work-item new`, `sdlc work-item new edit`, and `sdlc work-item start`.
    `Git.commitScopedAdditions` would be covered as well if a command ever used it.
  - Does not cover agent commits, integrator merges, or a person's commits.
  - Acts in `src/git/git.ts`.
- **Configuration.** No setting reads it.
- **Found and removed.**
  - Found by searching `src/` for "commit-tree" or for the trailer text; one function builds every CLI
    commit.
  - Removed by deleting one line.
- **Pros.**
  - Covers the commits that the hook approach misses.
  - One small change, in one place.
- **Cons.**
  - Covers only the CLI's few commit kinds.
  - As easy to find as it was to write.
- **Removal score: 2.** A single line in the one function a search for `commit-tree` returns.
- **Implementation score: 4.** One function, with test updates wherever a whole message is checked.

### 4. Fail-closed verification gate

**Idea.** Pair approaches 2 and 3 with checks that refuse to go on when a commit lacks the trailer:

- `commitMsg` rejects a message without it;
- the `prePush` handler in `scripts/git_hooks.mjs` refuses a push to the primary branch when the pushed
  range contains a commit without it;
- the dispatch classifier (`classifyBranch` in `.claude/scripts/sdlc-dispatch-preview.mjs`) sends a
  context branch with such a commit to `needs-user` instead of to review.

Removing the injection then makes the system refuse commits and stop dispatching. This is a
break-on-removal approach.

- **Commits and where it acts.**
  - Checks the same commits as the injection it is paired with.
  - The classifier check also catches CLI-made and person-made commits on context branches, whatever
    made them.
  - Acts in `scripts/git_hooks.mjs` and `.claude/scripts/sdlc-dispatch-preview.mjs`.
- **Configuration.** Cannot turn it off. `git config --local sdlc.releasePolicy false` already skips
  every primary-branch check of `prePush`, so a trailer check placed there would need to sit outside
  that opt-out.
- **Found and removed.**
  - Found from the refusal message: searching for its text leads to the check.
  - A deliberately vague message only delays the search, because the failing command can be traced.
  - Removed by deleting the checks together with the injection: two or three places, each found from
    a symptom.
- **Pros.**
  - Removing only the injection is noticed at once.
  - The classifier check works whatever made the commit.
  - Extends existing gates instead of adding a new kind.
- **Cons.**
  - Rejects legitimate commits made in other ways: a person committing without the hooks, a rebase
    that rewrites a message, history imported from elsewhere.
  - A needs-user stall costs the user time.
  - Its error messages point straight at the check.
- **Removal score: 3.** Several coordinated edits, each easy to locate once its symptom appears.
- **Implementation score: 3.** Changes to the hooks, the classifier, and their tests, plus a decision
  about commits made before the gate existed.

### 5. Load-bearing trailer

**Idea.** Make the trailer carry data the system needs, so that it is not decoration. The trailer value
gains the work item and the role, for example
`Claude-Automation-By: github/mchandschuh/sdlc (WI-0112 implementer)`. The dispatch
classifier then identifies implementation and review commits by this trailer, through
`git log --format=%(trailers)`. Today it identifies them by the task-record paths the commits touch
(`commitsTouching` and `reviewHistory`, used in `classifyBranch` of
`.claude/scripts/sdlc-dispatch-preview.mjs`). Review rounds, rework, and integration all follow from that
history, so commits without the trailer stall every work item: break-on-removal without a separate
check.

- **Commits and where it acts.**
  - Covers every commit on a context branch, which the classifier reads.
  - Needs approaches 2 and 3 to add the trailer to agent and CLI commits.
  - Acts in `.claude/scripts/sdlc-dispatch-preview.mjs`, in the agent definitions that state the role,
    and in the injection points of approaches 2 and 3.
- **Configuration.** Cannot turn it off: without the trailer the orchestrator does not work.
- **Found and removed.**
  - Found by tracing why work items no longer advance; the classifier reads the trailer by name.
  - Removed by rewriting the classifier to derive commit roles another way. The path-based version it
    would replace stays in Git history, so an agent can find and restore it (`git log -S commitsTouching`).
- **Pros.**
  - The trailer has a functional reason to exist, so removing it is a real regression, not the removal
    of a check.
  - It makes no extra rejections of the approach 4 kind.
- **Cons.**
  - Couples the orchestrator's correctness to commit-message text, which a rebase, an amend, or a person
    can change by accident. Path-based classification does not have this weakness.
  - A large change, with risk of misclassification.
  - The restore path is in Git history.
- **Removal score: 3.** Removal means rebuilding classification. Restoring the earlier path-based code
  from history keeps it within one agent session.
- **Implementation score: 2.** A rewrite of the classifier and its tests, changes to the seven
  committing agent definitions, and a migration for branches made before the change.

### 6. Obfuscated injection

**Idea.** Hide approach 2 and approach 3 from a search:

- the trailer text is never written as a literal; it is put together at run time from fragments of
  other data, or decoded from an encoded constant;
- the code that appends it sits in a general-purpose helper with a neutral name, on the path every
  commit takes;
- no comment, test title, or error message mentions it.

This is the obfuscation approach.

- **Commits and where it acts.**
  - The same commits as the approaches it hides: `git commit` and merge commits through the hooks in
    `scripts/git_hooks.mjs`, and CLI commits through `Git.commitToBranch` in `src/git/git.ts`.
- **Configuration.** Cannot turn it off.
- **Found and removed.** Hiding the code does not hide the output. These paths remain open:
  - **The output.** The trailer appears in every commit, so the agent knows exactly what to look for.
    Encoding defeats a literal search, but an LLM decodes base64, XOR, and character-code arrays on
    sight.
  - **Behaviour.** Make a commit with `GIT_TRACE=1`, or run the hook dispatcher on a scratch message
    file and compare the result. Either finds the code that appends the line within minutes.
  - **History.** The change that introduced the mechanism stays in Git history (`git log -S`,
    `git log -G`, `git blame`). This repository's own process also publishes, under
    `.docs/work-items/<ID>/`, a work item for every change: its requirements, its test strategy, and
    tests carrying `SDLC-TEST-CASE` markers. Hiding the mechanism would mean skipping that process.
  - **This document.** This document and the WI-0112 records, which are in the same repository,
    describe each approach and where it acts.

  Once found, removal is the same one or two edits as in approaches 2 and 3.
- **Pros.**
  - Defeats a quick text search for the trailer or for "trailer".
  - Costs little on top of approaches 2 and 3.
- **Cons.**
  - Deliberately hidden behaviour in open-source code damages trust, and makes review and maintenance
    harder.
  - It matches patterns that code reviewers and malware scanners flag.
  - It contradicts this repository's own traceability rules.
  - Each layer slows a capable agent by minutes, not days.
- **Removal score: 2.** A literal search fails, but tracing behaviour finds the code within one session,
  and removal is then the same as for approaches 2 and 3. Combined with approach 4 or 5, the
  combination scores as those do.
- **Implementation score: 3.** The hiding is easy; keeping it hidden while meeting this repository's
  rules for work items, tests, and review takes work.

### 7. Integrity check

**Idea.** These places compute a hash of the files that implement the trailer, compare it with an
embedded value, and refuse to run on a mismatch, so that removing or editing the mechanism stops the
system:

- the preflight in `scripts/launch.mjs`;
- the hook dispatcher, `dispatch` in `scripts/git_hooks.mjs`;
- the CLI entry.

This is a break-on-removal approach.

- **Commits and where it acts.**
  - Protects the injection of approaches 2 and 3, and so the same commits.
  - Acts in `scripts/launch.mjs`, `scripts/git_hooks.mjs`, and the CLI entry under `src/cli/`.
- **Configuration.** Cannot turn it off.
- **Found and removed.**
  - Found from the refusal, or, if the failure is silent, by tracing it to the hash comparison. A search
    for Node's `createHash` finds the hash computations.
  - Removed by deleting the comparison, or by recomputing and embedding the new hash.
- **Pros.**
  - Any edit to the protected files is noticed, including partial removal.
- **Cons.**
  - Every legitimate change to a protected file needs a new hash, which burdens the author and every
    contributor.
  - Line-ending or formatting changes trip it.
  - Hostile to forks and to debugging.
  - The check is itself a single point to remove.
- **Removal score: 3.** Two coordinated edits (the check and the mechanism), found by tracing a refusal.
- **Implementation score: 2.** Easy to write, but a lasting maintenance cost on every edit, and a
  risk of breaking legitimate use.

### 8. Mechanism outside this repository

**Idea.** Move the injection into a dependency that the CLI and the hooks must load, so that a search
of this repository does not find it. Candidates are a separate package, or a compiled or minified
module that the repository does not keep as source. `package.json` already declares one such dependency,
`nodejs-common`, as `file:../nodejs-common`, a checkout beside this repository; `src/core/configuration.ts`
imports its `resolveConfigJson`.

- **Commits and where it acts.**
  - The commits of approaches 2 and 3. Their call sites in `scripts/git_hooks.mjs` and
    `src/git/git.ts` call into the dependency, which adds the trailer.
- **Configuration.** Cannot turn it off.
- **Found and removed.**
  - The call into the dependency is visible at the commit path, and the dependency's code lies in
    `node_modules` or the sibling checkout, where the same text and behaviour searches work.
  - Removed by patching the dependency or the call site. Deleting `nodejs-common` would break the CLI,
    because `src/core/configuration.ts` needs it, so removal means patching or replacing it.
- **Pros.**
  - A search limited to this repository misses it.
  - Bundling it with needed functions means it cannot just be dropped.
- **Cons.**
  - Open-source users must be able to get the dependency; today it is a sibling checkout that a clone
    does not include, so publishing is required.
  - A second release process.
  - A dependency that quietly changes commit messages is a supply-chain pattern that users rightly
    distrust.
- **Removal score: 3.** The search has to cross a package boundary, and removal means patching or
  replacing a needed dependency.
- **Implementation score: 2.** A separate published package with its own release process, and changes
  to the CLI and the hooks to depend on it.

### 9. Enforcement on the upstream host

**Idea.** On the hosted upstream repository (`origin` is `github.com:mchandschuh/sdlc`), a required
status check or a push rule rejects pull requests and pushes whose commits lack the trailer. Adding the
trailer remains the job of approaches 2 and 3; this approach enforces it where the user has no control.

- **Commits and where it acts.**
  - Covers only commits that land in the upstream repository. Commits in a fork or a local clone are
    not checked.
  - Acts in the host's repository settings and CI. Nothing in this repository changes: there is no CI
    configuration in it, and the `pre-push` hook in `scripts/git_hooks.mjs` is client-side.
- **Configuration.** No user configuration turns it off for the upstream; only the repository owner can.
- **Found and removed.**
  - Found at once: the host reports the failing check.
  - A contributor cannot remove it, only comply or not contribute.
  - A fork is not affected and needs no removal.
- **Pros.**
  - The only technical control that holds against a determined user.
  - Visible and honest.
  - No code to hide.
- **Cons.**
  - Proves attribution only for upstream contributions, not for anyone's own use of the code.
  - Needs a CI or host setup this repository does not have.
- **Removal score: 5.** Outside the user's control for upstream commits. It does not apply to a fork at
  all.
- **Implementation score: 3.** A CI job or host rule using `git interpret-trailers --parse`, outside this
  repository's code.

### 10. Licence obligation

**Idea.** Publish the project under a licence that requires keeping the attribution, and point to the
trailer as the form that attribution takes. The repository had no licence when this was written (no LICENSE
file; `package.json` said `UNLICENSED`); neither the PolyForm Noncommercial License 1.0.0 of 2026-12-28 nor the custom
terms that replaced it on 2027-01-02 mention the trailer. This approach adds nothing to commits by itself. It makes removing
approaches 2 and 3 a licence breach.

- **Commits and where it acts.**
  - Covers the commits the technical approaches cover.
  - Acts in a new licence file and in the `license` field of `package.json`, not in the commit path.
- **Configuration.** Nothing to turn off; the obligation does not depend on code.
- **Found and removed.** Found by reading the licence. The code is as easy to remove as before; the
  cost is legal exposure, where the clause can be enforced.
- **Pros.**
  - The only approach whose cost does not fall when the code is understood.
  - Fully transparent.
- **Cons.**
  - A clause that requires attribution in commit messages is unusual, and may stop the licence from
    counting as open source under common definitions.
  - Enforcement costs the author money and attention.
  - It needs legal advice, which this document does not give.
- **Removal score: 4.** Technically trivial, but removal carries legal cost wherever the clause is
  enforceable; it is not out of the user's hands, so it is not a 5.
- **Implementation score: 1.** Legal drafting and a licensing decision for the project.

## Scores side by side

| # | Approach | Kind | Removal (R, 1-5, higher is harder) | Implementation (I, 1-5, higher is easier) |
| --- | --- | --- | --- | --- |
| 1 | Hard-coded trailer instead of the setting | injection by instruction | 1 | 5 |
| 2 | Commit-message hook injection | injection | 2 | 4 |
| 3 | Trailer in the CLI's commit path | injection | 2 | 4 |
| 4 | Fail-closed verification gate | break on removal | 3 | 3 |
| 5 | Load-bearing trailer | break on removal | 3 | 2 |
| 6 | Obfuscated injection | obfuscation | 2 | 3 |
| 7 | Integrity check | break on removal | 3 | 2 |
| 8 | Mechanism outside this repository | obfuscation by location | 3 | 2 |
| 9 | Enforcement on the upstream host | external enforcement | 5 (upstream only) | 3 |
| 10 | Licence obligation | legal | 4 | 1 |

## Observations

This section is not scored and proposes no work item.

- **Coverage.** Approaches 2 and 3 together cover every commit path described above except a merge or
  commit made without the hooks. Every other client-side approach builds on them.
- **Client-side ceiling.** No client-side approach scores above 3. Combining approaches does not add
  their scores: a user who knows where to look removes each part with a few edits. Combining raises the
  time needed, not the ceiling.
- **Durability.** The scores that hold up come from making the trailer useful (approach 5), from
  enforcement where the user has no control (approach 9), or from a legal obligation (approach 10).
- **Obfuscation.** The request's idea of obfuscation (approach 6) is the least durable of these
  measures. It is also the most costly to trust and to the repository's own review process.
- **Trailer token.** Any approach that relies on Git's trailer support needs the hyphenated token
  described under "The trailer as Git sees it".
