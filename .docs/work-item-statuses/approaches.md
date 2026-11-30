# Approaches to defining work-item statuses

sdlc aims to be a general solution: the agentic systems that integrate it range
from a single agent that implements and merges its own work to pipelines with
security review, staging deployment and several sign-offs. This document
compares four ways to define the status values, gives the pros and cons of
each, and says how each serves a system simpler than this repository's flow
and one more complex. It ends with the recommended approach.

The examples used throughout:

- **Simpler system:** one agent plans, implements and merges; there is no
  strategy review and no independent reviewer. It needs about four states:
  requested, in progress, done, dropped.
- **This repository's flow:** the planner, strategy reviewer, implementer,
  scope-request reviewer, reviewer and integrator of `.claude/agents`, with the
  statuses of [recommended-statuses.md](recommended-statuses.md).
- **More complex system:** the same flow plus a security review after code
  review, a staging deployment with a soak period, and a product sign-off
  before merge, each done by its own agent or person.

## Approach A: stage derived from facts, status not authoritative (today)

The status field exists, but the dispatcher derives the stage from branches,
commits, task records, review decisions, round files, orchestrator state,
claims and dependencies ([current-statuses.md](current-statuses.md)).

**Pros**

- The stage can never disagree with the evidence, because it is computed from
  the evidence each time.
- No agent has to remember to change a status, so no status commit can be
  forgotten or wrong.
- Adding a fact to the derivation needs no record migration.

**Cons**

- The rules live in one script; to know why an item is in a stage one has to
  read the code, and `sdlc work-item list` cannot show it.
- Every cycle reads many Git objects per item, and the cost grows with branches
  and history.
- Priority can only be added as one more input to the derivation, so
  orchestration is not "status plus priority".
- An integrating system cannot change the flow without rewriting the
  derivation, and the derivation encodes this repository's record layout
  (task types, file names, commit patterns).

**Simpler system:** poorly served. Its records do not have the task records,
review files and commit patterns the derivation expects, so it would have to
imitate them or replace the classifier.

**More complex system:** poorly served. Each new step (security review,
staging) needs new facts and new rules in the shared script, and the rules for
different systems cannot coexist without configuration the script does not
have.

## Approach B: a fixed set of status values in the work-item schema

The schema's `status` enum lists the values, and sdlc defines their meaning,
the acting agent and the transitions, as in recommended-statuses.md.

**Pros**

- The schema validates every value; a typo fails `work-item validate` and the
  pre-commit hook.
- One shared vocabulary: commands, hooks, agents and people mean the same
  thing by `in-review`.
- Dispatch reads one field per item and orders by priority, which is cheap and
  explainable.
- sdlc can test the whole state machine, because it knows all of it.

**Cons**

- Any new step needs a new schema version, a migration and new releases of the
  commands, hooks and agents.
- A system must carry every value whether or not it uses it, and cannot rename
  values to its own vocabulary.
- An agent must commit each change, so a forgotten or wrong transition is
  possible and must be caught by validation or review.

**Simpler system:** usable but heavy. It could use a subset (`requested`,
`ready`, `in-progress`, `complete`, `withdrawn`), but the schema, the commands
and the documentation still present `plan-review`, `scope-review` and the rest,
and validation cannot tell it that a skipped status is not expected.

**More complex system:** poorly served. A security review or staging step has
no value of its own; it must either overload an existing one (`in-review`
meaning two different reviews, which breaks "one status, one meaning") or wait
for sdlc to add values that only it needs.

## Approach C: status values defined dynamically by the integrating system

The schema's `status` is any string matching a name pattern. The integrating
system declares its statuses in a committed registry file: each status's
meaning, acting agent and allowed transitions. sdlc reads the registry to
validate records and dispatch.

**Pros**

- Each system uses exactly the states it needs, with its own names.
- New steps need no sdlc release: the system adds a status and an agent for
  it.
- The state machine is data, so it can be validated, displayed and documented
  from the registry.

**Cons**

- sdlc no longer knows what any value means. Behavior that depends on meaning
  breaks unless the registry also states it: which status satisfies
  `dependsOn`, which one counts toward the steward and the release impact
  (today `complete`), which one is waiting for the user, which statuses are
  dependency-gated, and which are terminal.
- Validation moves from the schema to sdlc reading the registry; a record is
  valid only together with a registry version, so registry changes need their
  own migration rules.
- Systems stop sharing vocabulary: tools, reports and agents written for one
  registry do not transfer to another.
- A misconfigured registry (an unreachable status, a status with no way out, a
  transition to an undefined value) breaks the flow at run time unless sdlc
  checks the registry itself.

**Simpler system:** well served. It declares four statuses and its one agent;
nothing else appears.

**More complex system:** well served for expressiveness: it adds
`security-review`, `staging` and `sign-off` with their agents. It must, however,
also state for each one everything sdlc used to know implicitly, and every
sdlc feature that keys on a meaning (dependencies, release impact, steward) has
to be expressed through the registry.

## Approach D: fixed categories, with statuses defined by the integrating system (hybrid)

sdlc fixes a small set of **categories** whose meaning it implements, and a
**default profile**: the recommended status set. An integrating system may
replace or extend the profile in a committed registry. Every registry status
declares:

- its category, one of:
  - `agent`: an agent acts on it; the status names the agent;
  - `user`: waiting for a user decision (the entry session asks);
  - `parked`: no one acts; the item can return (today `deferred`);
  - `done`: terminal and successful; satisfies `dependsOn`, counts toward the
    steward and the release impact;
  - `cancelled`: terminal and unsuccessful; never satisfies `dependsOn`;
- for the `agent` category, the agent it selects and whether it waits for
  `dependsOn` (as `ready` and `rework` do);
- its allowed transitions and who makes each; and
- its order for the "closest to done" tie-breaker.

sdlc validates the registry itself (every transition target is defined, every
non-terminal status has a way out, every status is reachable from the initial
one, exactly one initial status exists) and validates each record against the
registry version it names. Dispatch keeps the rule of recommended-statuses.md
unchanged: category and agent from the status, then effective priority, then
unblocks weight, then unblocks count (WI-0233), then closeness to done, then,
within `plan-accepted` and `approved`, which share one place, the candidate
that has waited longest (oldest tip author date of the branch the integrator
lands), then identifier.

**Pros**

- sdlc keeps the meaning it needs: dependencies, release impact, the steward
  and the needs-user questions key on categories, which every system shares,
  not on names.
- A system with no registry gets the default profile and behaves exactly like
  approach B.
- Systems can rename, drop or add statuses without an sdlc release, and the
  dispatcher needs no change to start a new agent for a new status.
- The registry is data that sdlc can check before any record uses it.

**Cons**

- Two layers to understand (categories and statuses) instead of one.
- sdlc must ship and test the registry format, its validation and its
  versioning, in addition to the default profile.
- A record is validated against a registry, so changing the registry needs a
  migration of the records that use a removed or renamed status.
- Tools that display statuses must read the registry to explain a custom one;
  only the category is universal.

**Simpler system:** well served. Its registry has four statuses: `requested`
(`agent`, the one agent), `in-progress` (`agent`, the same agent), `complete`
(`done`) and `withdrawn` (`cancelled`). Dependencies, `work-item next` and the
release impact keep working because they key on categories.

**More complex system:** well served. It adds `security-review` and `sign-off`
(`agent`, each with its own agent) and `staging` (`agent`, a deployment agent)
between `approved` and `complete`, and its registry states the transitions.
Nothing in sdlc changes, and the steward and release checks still see `done`.

## Comparison

| | A: derived | B: fixed enum | C: dynamic | D: categories + dynamic |
| --- | --- | --- | --- | --- |
| Orchestration by status and priority | No | Yes | Yes, if the registry states the agent | Yes |
| Validation | None of the stage | Schema | Registry, checked by sdlc | Schema for the category set, registry for statuses |
| New step without an sdlc release | No | No | Yes | Yes |
| sdlc features that need meaning (dependencies, release, steward) | Built in | Built in | Must be configured per system | Built in, keyed on categories |
| Simpler system | Poor | Usable, carries unused values | Good | Good |
| More complex system | Poor | Poor | Good, with more configuration | Good |
| Cost to sdlc | Classifier upkeep | One schema and migration | Registry format, validation and versioning | Registry format, validation, versioning, and a default profile |

## Recommendation

Adopt approach D, introduced in two steps:

1. Make the recommended status set the default profile, implemented as
   approach B: a successor to work-item/v3 with these values, the migration of
   existing records by the mapping in recommended-statuses.md, and dispatch by
   status plus priority. This alone meets the request's need for orchestration
   based on status and priority, and it fixes today's double meaning of
   `complete` and the five unused values.
2. Then add the category layer and the registry, with the default profile
   expressed as a registry, so integrating systems can define their own
   statuses.

Reasons:

- It is the only approach that serves both the simpler and the more complex
  system well while keeping the features sdlc implements itself
  (dependencies, release impact, steward, user questions) working for every
  system, because those features key on a small fixed set of categories that
  sdlc defines.
- A system that defines nothing gets the fixed, schema-validated behavior of
  approach B, so the generality costs nothing to a repository that does not
  use it.
- Doing step 1 first lets the default profile, its transitions and its
  dispatch rule be proven in this repository's own flow before their shape is
  frozen into a registry format. The second step is then a change of where the
  values are defined, not of what they mean.
- Approach A stays useful as a consistency check (does the recorded status
  agree with the branch evidence?) but not as the way the stage is chosen.

Each step would be its own work item. This work item files none of them.
