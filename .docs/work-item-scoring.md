# Work item scoring

WI-0294 adds a scoring step before planning. `sdlc-work-item-scorer` reads a written request and the code it
touches, rates it under named keys, and commits the ratings as the score record
`.docs/work-items/<ID>/work-item-score.json` on the work item's planning branch. The planner and the
implementer start on `haiku` when the record rates `complexity` and `levelOfEffort` `routine`; every other
agent keeps the model its definition declares.

This document records the research behind the scale, how the scorer rates each default key, the record and its
custom keys, the model rule and the `scoring` setting, and how the score relates to the other scoring in this
repository.

## 1. Research: how software work is scored

No method predicts effort from a request alone. Each one below measures something different, and the scorer
takes only what it can judge by reading a request and the code it touches.

| Method | What it measures | What the scorer takes from it |
| --- | --- | --- |
| Relative estimation: story points, t-shirt sizes, planning poker | The size of one item compared with items already done, on a coarse ordinal scale (1, 2, 3, 5, 8 or S, M, L). It folds effort, complexity and uncertainty into one number, and its value is the shared comparison, not the number. | A coarse ordinal scale with few steps. Three levels, `routine`, `moderate` and `high`, because finer steps would claim more precision than a reading of the request has. Every score is relative to work items already done in this repository, and the rationale names the comparison. |
| Function points (IFPUG, COSMIC) | The size of a system from what it exposes to its users: inputs, outputs, inquiries, internal and external files, interfaces. It is independent of the language and the people. | The idea of counting what the change exposes instead of how many lines it touches: commands, options, records, schemas and hooks that a consumer sees. A change to such a surface counts for more than the same number of lines inside a module. |
| COCOMO and COCOMO II | Effort in person-months from size (thousands of lines) and scale and cost drivers (complexity, required reliability, team experience, reuse). | The drivers, not the formula: required reliability becomes `risk`, product complexity becomes `complexity`, and reuse of an established pattern lowers both. The scorer computes no number of person-months. |
| Code metrics: cyclomatic complexity (McCabe), cognitive complexity (SonarSource), coupling and churn | How many independent paths a function has, how hard it is for a person to read, how many parts depend on each other, and how often a file changes. | Cognitive and cyclomatic complexity of the code the request touches: a request that changes a function with many branches is more complex than one that adds a record next to a similar one. High coupling and frequent change to the touched files raise `complexity` and `risk`. The scorer reads the code and judges these, and runs no metrics tool. |
| Likelihood-and-impact risk matrix (ISO 31000, FMEA) | Risk as the likelihood of a defect times its impact, each rated on a short scale. | The shape of `risk`: how likely a wrong change is, and how much it costs when it goes wrong undetected. The planner's existing `high` criteria are the impact side of the matrix for this repository. |

Two points of method follow from the research.

- **Size is not complexity is not risk.** A change can be large and routine (the same edit in twelve files), small
  and complex (one function with many interacting rules), or small and risky (a one-line change to a Git hook).
  The record keeps the three apart instead of one score, so each reader uses the one it needs.
- **Relative and coarse.** The scorer compares the request with completed work items and rates it on three levels.
  A rationale that names the evidence is required, so a score can be argued with and corrected.

## 2. The default keys

Each score is a `level` on the planner tier scale, `routine`, `moderate` or `high`, and a `rationale` of one or
two sentences that names the facts it rests on. When the evidence for two levels is equal, the scorer takes the
higher one: a score that is too high costs a stronger model, and a score that is too low costs rework.

### `complexity`

What it rates: how many parts, rules and interactions the change touches, and how hard they are to get right
together. It does not rate how much typing the change needs (`levelOfEffort`) or what a defect would cost (`risk`).

| Level | Criteria |
| --- | --- |
| `routine` | One module, document or record changes, and a completed work item changed code of the same kind in the same way: the request follows an established pattern. One observable behavior. The requirements need no decision between two designs. |
| `moderate` | Several modules change together, or one public command's behavior changes, or two existing parts gain a new interaction. The design is open in places, and the request and the code settle it. |
| `high` | The change spans several concerns at once (for example a stage, a schema, a hook and a configuration key), adds an ordering, concurrency or locking rule, or has no established pattern in the repository to follow. |

### `risk`

What it rates: the likelihood that the change is wrong in a way tests or a reviewer would miss, times the cost
when it goes wrong. The `high` criteria are those of `.claude/agents/sdlc-planner.md`, section 1 ("Scope
first"), which stay the planner's own decision for the tier.

| Level | Criteria |
| --- | --- |
| `routine` | Documentation, tests, or an addition that no existing reader depends on, behind a setting that is off by default or a path that no existing flow takes. A mistake is visible in the first test run. |
| `moderate` | A public command's output or a record that other code reads changes, or a shared helper changes, but the behavior is covered by existing tests and a mistake is found by them or by the reviewer. |
| `high` | The change alters a schema, a Git hook, an agent guard, merge or lock behavior, or an invariant; or it needs another open work item's behavior to exist first and that dependency is not obvious; or a reported bug does not reproduce; or two readings of the request would produce incompatible public contracts and the request gives no basis to choose. |

### `levelOfEffort`

What it rates: the amount of work, in files and tests, apart from how hard it is. The thresholds count the files
the change touches besides records, and the scorer compares them with the work items completed in this repository
that changed the same kind of code.

| Level | Criteria |
| --- | --- |
| `routine` | At most about three files besides tests and records, and at most one new test file. |
| `moderate` | About four to ten files, or two to three new test files, or one document of substance with the code it describes. |
| `high` | More than about ten files, or several new test files and a schema or a new agent definition with its documentation. |

## 3. The record

The score record is `.docs/work-items/<ID>/work-item-score.json`, validated by
`schemas/work-item-score/v1/work-item-score.schema.json`:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/work-item-score/v1",
  "workItemId": "WI-0294",
  "scoredBy": "sdlc-work-item-scorer",
  "scoredAt": "2026-12-03T12:00:00Z",
  "scores": {
    "complexity": { "level": "routine", "rationale": "One module changes, following an existing pattern." },
    "risk": { "level": "moderate", "rationale": "A defect would misclassify work items; a reviewer would notice." },
    "levelOfEffort": { "level": "routine", "rationale": "About four files and one test file." }
  }
}
```

- The record is a closed object with `schema`, `workItemId`, `scoredBy`, `scoredAt` and `scores`.
- `scores` is a key-value object of named scores. `complexity`, `risk` and `levelOfEffort` are required, so every
  reader can rely on them. Each score is a closed object of `level` and `rationale`.
- **Custom keys.** Any further key whose name matches `^[a-z][A-Za-z0-9]*$` is admitted, with the same score
  shape, for example `securityImpact` or `dataMigration`. A repository adds a custom key by naming it in a
  record; the schema needs no change. A reader that does not know a key ignores it: the dispatch classification
  reads only `complexity` and `levelOfEffort`, and no custom key changes a stage. A model-policy/v1 rule
  (`schemas/model-policy/v1`, SKILL.md section 7, "Model policy") may test a custom score key's level, as
  `score.scores.<key>.level`, and a planning count; no dispatch consults a policy yet, so no custom key changes
  a model today.
- The scorer commits the record alone, on the planning branch, in one commit. The planner keeps it unchanged in
  every planning commit, so the record merges to the primary branch with the plan and the implementer stages read
  it there.
- The record is a separate document and not a member of `work-item.json`: the work-item schemas are unchanged.

## 4. The `scoring` setting and the `score` stage

`scoring` is an orchestrator configuration key, `"off"` by default and `"on"` in the committed
`.sdlc/config.json` of the sdlc repository. It is a team policy key, set like `acceptance`.

- With `scoring` `"on"`, a request that the dispatch classification would give `plan` for lack of planning
  records, and whose planning branch (or the primary branch, when the branch does not exist) holds no score
  record, has the stage `score`. The dispatcher starts `sdlc-work-item-scorer` for it under the planner caps and
  claims, directly after the `plan` stage in the start order. The request waits on a front-matter `dependsOn`
  or on a recorded planning wait exactly as before, and a request whose planner asked for the upgrade stays `plan`.
- A planning branch whose only commit beyond the primary branch adds the score record is `plan` again, with the
  planner, whatever the setting says; a planning branch that already holds planning records is classified as
  before, so work items that were planned before scoring existed are never sent back to the scorer.
- With `scoring` `"off"` nothing is `score`, and every classification is unchanged.
- `sdlc work-item dispatch` is not changed: it reports planning-branch stages as `plan` and has no `score` stage.
  The agent-level classification, `sdlc work-item dispatch agents`, which the dispatcher reads, has it.

## 5. The model rule

A start entry of `sdlc-planner` (stages `plan` and `plan-revise`) or of `sdlc-implementer` (stages `implement`,
`rework` and `resume`) carries `model: "haiku"` when the work item's score record validates against
work-item-score/v1 and rates both `complexity` and `levelOfEffort` `routine`. The planner stages read the record
on the planning branch, and the implementer stages read it on the primary branch, where the merged plan put it.

- `risk` does not select the model: a `routine` change can be a `high`-risk one, and the planner's own `high`
  criteria still make it ask for the upgrade. The upgrade model of an upgraded planner replaces `haiku`.
- The strategy reviewer, the reviewer, the integrator, the scope-request reviewer, the scorer and every other
  agent keep their declared model: they are the checks on the cheaper model's work.
- A missing record, a record that does not validate (a level outside the three, a file that is not JSON), or a
  rating of `moderate` or `high` gives no `model`, as before the step existed.

## 6. Alignment with the other scoring in this repository

The repository already has four related things. The score duplicates none of them, and no conflict was found.

| What | Who writes it, when | What it is for | Relation to the score |
| --- | --- | --- | --- |
| The `complexity` ratings of `work-item.json` (WI-0098): `planning`, `implementation` and `testing`, each `routine`, `moderate` or `high` | The planner, in the plan it commits. | A record, for readers of the work item, of how hard the planner found planning, implementing and testing. It selects no model. | Same three-level scale, and the same words, on purpose. The ratings are written after planning and describe the plan; the score is written before planning from the request and selects the model. The score does not replace the ratings and does not read them. Where they differ, the plan's ratings describe the plan as made and the score describes the request as received. |
| The planner tier of `.claude/agents/sdlc-planner.md`, section 1, recorded in the orchestrator state | The planner, as its first step. | Sets the planner's budget and effort and, for `high`, requests the upgrade. | The scorer's `risk` criteria for `high` are the planner's `high` criteria, so the two agree on what is dangerous. The planner remains the one that decides the tier, because it has read the whole request and plans the work; a `haiku` planner that finds a `high` item still requests the upgrade. |
| The scoping step proposed in `.docs/llm-modularization.md` (P3 and C2, `sdlc work-item scope`, WI-0113) | Proposed: a command that applies the mechanical criteria in code and asks one inference call for the rest, and commits the result to the planning branch. | Removes the planner run that only asks for the upgrade. | This is that step performed as an agent step before the planner: it commits its result to the planning branch, ahead of the planner, as the proposal describes. If a later work item implements `sdlc work-item scope` as a command, it can write this record or replace the agent; the record and the model rule stay valid. Nothing here implements the proposed command. |
| `work-item-assessment/v1` | Nothing: a seed schema that no command or agent writes. | Assesses the quality of an intake request (strengths, ambiguity, questions) with `assessmentScore` values on 0 to 100 scales. | A different subject: the quality of the request, not the size, complexity, risk or effort of the work. Its scales are numeric and the score's are three named levels. The two do not overlap; if the assessment is ever written, the two records can sit side by side. |
