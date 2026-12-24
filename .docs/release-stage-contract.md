# Release stage contract

This document and seven JSON schemas define how a repository releases, packages, publishes and deploys, and what its own
commands receive and return (WI-0356). The release model, the version rule and the release receipt are in
[release-methodology.md](release-methodology.md) and belong to the work items it names.

**Nothing reads these files yet.** The runner is WI-0357, the configuration commands are WI-0358, and the stages are WI-0359 to
WI-0363. Every "sdlc does" below states what those parts must do.

## The schemas

Each schema is closed and versioned. Its `$id` is `https://schemas.handschuh.dev/sdlc/<name>/v1`.

| File | `$id` | What it describes |
| --- | --- | --- |
| `schemas/sdlc-release-config/v1/sdlc-release-config.schema.json` | `https://schemas.handschuh.dev/sdlc/release-config/v1` | `.sdlc/release/release.json` |
| `schemas/sdlc-release-stage-config/v1/sdlc-release-stage-config.schema.json` | `https://schemas.handschuh.dev/sdlc/release-stage-config/v1` | `.sdlc/release/<stage>.stage.json`, one stage in its own file |
| `schemas/sdlc-release-environment/v1/sdlc-release-environment.schema.json` | `https://schemas.handschuh.dev/sdlc/release-environment/v1` | `.sdlc/release/environments/<name>.json`, one environment in its own file |
| `schemas/sdlc-release-description/v1/sdlc-release-description.schema.json` | `https://schemas.handschuh.dev/sdlc/release-description/v1` | the release description, the `release` member of an event |
| `schemas/sdlc-release-event/v1/sdlc-release-event.schema.json` | `https://schemas.handschuh.dev/sdlc/release-event/v1` | the message an invocation receives on standard input |
| `schemas/sdlc-release-invocation-output/v1/sdlc-release-invocation-output.schema.json` | `https://schemas.handschuh.dev/sdlc/release-invocation-output/v1` | the message an invocation returns |
| `schemas/sdlc-release-stage-receipt/v1/sdlc-release-stage-receipt.schema.json` | `https://schemas.handschuh.dev/sdlc/release-stage-receipt/v1` | the receipt of one run of one stage |

## The normal case

One file, `.sdlc/release/release.json`, in which each configured step is one shell line:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-config/v1",
  "package": {
    "build": "yarn build && yarn pack --filename dist/app.tgz"
  },
  "deploy": {
    "environments": {
      "staging": {
        "apply": "./scripts/deploy.sh staging"
      }
    }
  }
}
```

It builds one file for each release and deploys it to `staging`. These schemas have no setting for which files the built-in
`collect` takes: the work item that builds the package stage (WI-0359) defines that. Everything it leaves out keeps its default, and the stages it
leaves out (`release` and `publish`) do not run. [A configuration that uses every control](#a-configuration-that-uses-every-control)
is at the end.

## Stages and hooks

### The four stages

| Stage | Runs | Steps, in order |
| --- | --- | --- |
| `release` | once for a release | `check`, `create`, `push` |
| `package` | once for a release | `build`, `collect`, `store` |
| `publish` | once for each destination under `publish.destinations` | `check`, `upload`, `verify` |
| `deploy` | once for each environment under `deploy.environments` | `apply`, `health` |

There is no other stage and no other step. The stages run in the order of the table.

A destination and an environment have a name the user chooses (letters, digits, `.`, `_` and `-`, starting with a letter or
digit). The steps of `publish` stand in a destination and the steps of `deploy` in an environment; the `pre`, `action`, `post` and
`retry` of `publish` and of `deploy` themselves apply to each run of the stage.

### `pre`, `action` and `post`

Every stage, destination, environment and step takes `pre`, `action` and `post`. Each is an array of
[invocations](#invocations), never one invocation outside an array. **The invocations of an array run one after the other in the
order of the array.**

- `pre` runs before the action, `post` after it.
- `action` replaces the built-in action. It holds at least one invocation.
- The action of a stage that is not replaced is its steps, in the order of the table above. Each step runs its own `pre`,
  action and `post` before the next step starts.
- A step that has no `action` of its own and no built-in action does nothing.

A repository can replace:

- **one step**, by the `action` of the step: `"build": { "action": ["make"] }`, or shorter `"build": "make"`;
- **the whole action of a stage**, by the `action` of the stage: `"package": { "action": ["./package.sh"] }`. No step of the stage
  runs then. A stage, destination or environment that has its own `action` and also settings for one of its steps, both written in
  the same place, is an error.

### What each stage reports

Every stage reports to the later stages with a `report` in the [invocation output](#returning-json). The invocation output
schema defines the report of each stage.

| Stage | Members required in its report | What they hold | Step that gives the report |
| --- | --- | --- | --- |
| `release` | `stage`, `version`, `commit`, `tag` | the version, the release commit, and the tag with its `name` and `object` | `create` |
| `package` | `stage`, `files` | at least one file | `collect` |
| `publish` | `stage`, `files` | at least one file published to the destination | `upload` |
| `deploy` | `stage`, `files` | at least one file deployed to the environment | `apply` |

A file entry has `name`, `sha256` and `location`, and may have `size` (bytes) and `platform`. `location` is a path or a URL
where the file can be read.

While sdlc runs the built-in action, it makes the report itself. **A replaced action reports the same members**:

- When the whole action of a stage, or the action of the step that gives the report, is replaced, one of its invocations writes
  the report, complete. A report from any other invocation fails the stage (a second one of that action, one of another step, or
  one of a `pre` or `post` invocation), except as said below for `store`. So does a report for another stage.
- `release` and `package`: a replaced action that writes no report has failed, because sdlc cannot know what it made.
- `publish` and `deploy`: the files are the package files sdlc gave the action. When a replaced action succeeds and writes no
  report, sdlc reports those files, unchanged. An action that puts them somewhere and has a new `location` to tell writes the
  report itself.
- A replaced `store` may write the package report again, with the locations of the stored files and the same hashes.
- The version of a release is computed by sdlc's version rule and never chosen. A release report whose `version`, `commit` or
  `tag` disagrees with what sdlc computed and finds in the repository fails the stage.

### What sdlc always keeps

Whatever a repository replaces, sdlc keeps:

- **the file hashes**: every file in a report or a receipt has a `sha256`. sdlc computes it where it can read the file, and a
  reported hash that differs fails the stage;
- **the receipts**: sdlc writes the [stage receipts](#receipts) itself;
- **the order**: of the stages, of the steps and of the invocations;
- **published versions**: sdlc never overwrites a published version. A version that a destination already holds with the same
  files counts as done; with other content it is refused.

### Updating an installation is not a stage

Updating an installation is not a stage of the publisher's pipeline, and `update` is no stage name. The hooks of an update come
from the settings of the machine or the repository that installs, never from the publisher: nothing under the publisher's
`.sdlc/release/` and nothing inside a release runs when someone installs it. This contract does not define the format of those
settings.

## Invocations

### The members of an invocation

An invocation is an object, or a [plain string](#plain-strings).

| Member | Required | Meaning | Default |
| --- | --- | --- | --- |
| `id` | yes | the name of the invocation (same characters as a destination name) | |
| `run` | yes | a non-empty shell line, or a non-empty list of strings: a program and its arguments, run without a shell | |
| `timeLimit` | no | seconds one attempt may take; a whole number of at least 1 | `3600` |
| `workingDirectory` | no | a relative directory, without `..`, below the root of the checkout the stage runs in | `"."` |
| `variables` | no | the environment variables it requires, each `{ "name": ..., "secret": ... }`; `secret` is `false` by default | none |
| `onFailure` | no | `stop` or `warn` | `stop` in `pre` and `action`, `warn` in `post` |
| `retry` | no | the retry settings: `attempts`, `delay`, `backoff`, `retryOn` | the retry default of the stage |
| `condition` | no | `post` only: `success`, `failure` or `always` | `always` |
| `required` | no | the mark of a [required entry](#the-central-layer), for the central layer only | `false` |

The configuration names variables and never holds their values. A stage does not start while a required variable is not set.
The value of a secret variable is hidden in logs and receipts.

### Plain strings

A non-empty string can stand in place of an invocation object. It is one invocation that runs that shell line with every setting
at its default. A step written as a string, `"build": "make dist"`, is short for one `action` invocation:
`"build": { "action": ["make dist"] }`.

The `id` of an invocation written as a plain string is `<layer>-<n>`, where `<layer>` is the [layer](#layers) it is written in
(`central`, `repository` or `environment`) and `<n>` its position, from 1, in the array it is written in (1 for a step written as a
string). Under a destination or an environment the name is part of it: `<layer>-<name>-<n>`, for example
`environment-production-1`. In the normal case above, the `build` invocation is `repository-1` and the `apply` invocation is
`environment-staging-1`.

The ids of one phase of one stage, destination, environment or step are unique after the layers are combined; a repeated id is an
error.

### The event

Every invocation receives one JSON document on standard input, the event:

| Member | Meaning |
| --- | --- |
| `schema` | `https://schemas.handschuh.dev/sdlc/release-event/v1` |
| `stage` | `release`, `package`, `publish` or `deploy` |
| `step` | the step, when the invocation belongs to one |
| `destination` | required in the `publish` stage |
| `environment` | required in the `deploy` stage |
| `invocation` | `id`, `phase` (`pre`, `action` or `post`), `attempt` (from 1), `key`, and for `post` also `result` |
| `invocation.result` | `status` (`success` or `failure`), `duration` (seconds) and `attempts` |
| `release` | the [release description](#the-release-description) |
| `previous` | what earlier invocations of this run returned, in run order: `step`, `phase`, `id`, `values` |
| `files` | `package`, `publish` and `deploy`: the files of the package stage, or those collected so far while it runs |

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-event/v1",
  "stage": "publish",
  "step": "upload",
  "destination": "downloads",
  "invocation": { "id": "repository-downloads-1", "phase": "action", "attempt": 1, "key": "f3a1c6" },
  "release": {
    "schema": "https://schemas.handschuh.dev/sdlc/release-description/v1",
    "repository": "github.com/example/app",
    "branch": "main",
    "sourceCommit": "0123456789abcdef0123456789abcdef01234567",
    "version": "1.4.0",
    "previousRelease": { "version": "1.3.0", "commit": "0123456789abcdef0123456789abcdef01234567", "source": "tag" },
    "completedWorkItems": [{ "id": "WI-0001", "impact": "minor" }],
    "commit": "0123456789abcdef0123456789abcdef01234567",
    "tag": { "name": "1.4.0", "object": "0123456789abcdef0123456789abcdef01234567" }
  },
  "files": [
    {
      "name": "app-1.4.0.tgz",
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "location": "dist/app-1.4.0.tgz"
    }
  ]
}
```

### The `SDLC_*` variables

Each invocation also gets these environment variables. A variable whose value does not exist is not set.

| Variable | Value |
| --- | --- |
| `SDLC_STAGE`, `SDLC_STEP`, `SDLC_PHASE` | stage, step and phase |
| `SDLC_DESTINATION`, `SDLC_ENVIRONMENT` | the destination or environment of the run |
| `SDLC_INVOCATION_ID`, `SDLC_ATTEMPT`, `SDLC_ATTEMPT_KEY` | id, attempt number and key |
| `SDLC_RELEASE_REPOSITORY` | the root of the repository on this machine |
| `SDLC_RELEASE_VERSION`, `SDLC_RELEASE_COMMIT` | version and release commit |
| `SDLC_RELEASE_BASELINE_VERSION`, `SDLC_RELEASE_BASELINE_COMMIT` | version and commit of the previous release |
| `SDLC_RESULT`, `SDLC_DURATION`, `SDLC_ATTEMPTS` | `post` only: the members of `invocation.result` |
| `SDLC_OUTPUT` | the file to write returned JSON to |

### Returning JSON

An invocation returns JSON by writing one document to the file `SDLC_OUTPUT` names, valid against the invocation output schema.
Standard output and standard error go to the log and are never read as JSON. An invocation that writes nothing returns nothing.
A document that is not valid fails the attempt. Only the output of an attempt that succeeded counts.

The document has `schema` (required) and may have:

- `report`: what the stage [reports](#what-each-stage-reports) for later stages;
- `values`: any JSON object for later steps. sdlc does not read it; later invocations of the same run get it in `previous`.

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-invocation-output/v1",
  "values": { "imageDigest": "sha256:0123" }
}
```

### Failures

After its last attempt, **a failed `pre` or `action` invocation stops the stage, and a failed `post` invocation warns.** `onFailure`
overrides either: `stop` stops the stage, `warn` reports the failure and continues. An attempt fails when its exit status is not 0,
when it reaches its time limit, or when its output is not valid.

A stage that stops starts no further step. One destination or environment that fails does not stop or undo the others.

### `post`

A `post` invocation belongs to the stage, destination, environment or step it is written in. It **runs once, after the last
attempt** of everything before it there, **also when `pre` failed**. When a stage stops, the `post` of the step that was running
and then those of the destination or environment and of the stage run; steps that never started run nothing.

`condition` is `success`, `failure` or `always`; **the default is `always`**. A cancelled run counts as a failure, so `failure` and
`always` run.

The invocation receives the result, the duration and the number of attempts, as `invocation.result`:

- `status`: `success` or `failure` of the step or stage before its `post`;
- `duration`: the seconds that took;
- `attempts`: the attempts of the last `pre` or `action` invocation that ran (the failed one, after a failure), or of the built-in
  action; 0 when nothing was attempted.

### Retries

| Setting | Meaning | Default |
| --- | --- | --- |
| `attempts` | how many times at most, the first included; a whole number of at least 1 | `1` |
| `delay` | seconds before the second attempt | `0` |
| `backoff` | factor of at least 1 by which the delay grows before each further attempt | `1` |
| `retryOn` | exit statuses from 1 to 255 and `"timeout"` that are retried | every failure |

Every stage, destination and environment takes `retry`, the default of its invocations. A setting of an invocation wins over the
default, one setting at a time, and the more specific place wins between defaults.

**All attempts of one invocation in one run of a stage receive the same key**, `invocation.key` in the event and
`SDLC_ATTEMPT_KEY`. An interrupted run that is resumed keeps its keys. A new run, for example a second deploy of one version, has
new keys. So a script that sees a key again knows it is repeating the same work and can check what it already did. The key is an
opaque string.

## Configuration files

The files are under `.sdlc/release/` and are committed.

| File | Holds | Schema |
| --- | --- | --- |
| `release.json` | anything, up to the whole configuration | release config |
| `<stage>.stage.json` | one stage, for example `publish.stage.json` | release stage config |
| `environments/<name>.json` | the environment `<name>`, for example `environments/production.json` | release environment |

A stage file holds its stage under the member of the same name, which must be the stage the file name names. Moving a stage out of
`release.json` is cutting that member and pasting it into the new file:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-stage-config/v1",
  "publish": {
    "retry": { "attempts": 3 },
    "destinations": { "downloads": { "upload": "./scripts/upload.sh" } }
  }
}
```

An environment file holds the members of the environment directly; its name is the file name:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-environment/v1",
  "pre": [{ "id": "backup", "run": "./scripts/backup.sh" }],
  "apply": "./scripts/deploy.sh production",
  "health": "./scripts/health.sh production"
}
```

**Defining the same stage or environment in two places is an error; the two are never merged.** That is: a stage both in
`release.json` and in its stage file, or an environment in two of `release.json`, `deploy.stage.json` and `environments/`.
The `deploy` stage may stand in one file while its environments stand in files of their own.

**A stage that is left out does not run**: none of its invocations and none of its built-in actions. A stage is left out when no
[layer](#layers) has its member, its stage file or, for `deploy`, an environment. An empty member, for example `"release": {}`,
configures the stage with its built-in actions.

The `release` settings of WI-0340 (release gates, the installed check, version files and the content check) stay in
`.sdlc/config.json`. This contract defines no place for them under `.sdlc/release/`. WI-0358 moves them.

## Layers

The configuration is combined from these layers, outermost first:

1. **built-in**: sdlc's own actions and the defaults of this document;
2. **central**: a shared configuration that the repository pins;
3. **repository**: what `release.json` and the stage files set for a stage, and for its destinations;
4. **environment**: what one environment sets, in `release.json`, `deploy.stage.json` or its own file.

The rules:

- **`pre` arrays combine, the outer layer's entries first.**
- **`post` arrays combine, the outer layer's entries last**, so the outermost layer wraps everything.
- **The most specific `action` replaces the others.** The most specific layer that sets the `action` of a stage or of one of its
  steps decides: when it sets the stage's `action`, that runs and no step does; otherwise the steps run, and each step runs the most
  specific action set for it.
- When a stage's `action` runs, the steps' own `pre` and `post` do not. One set by the layer that set that `action`, or by a more
  specific layer, would never run and is an error.
- Inside one layer, what a destination or environment sets is more specific than what its stage sets: its `action` wins, for `pre`
  the stage's entries come first, and for `post` last.
- A retry setting comes from the most specific place that sets it.
- **Every entry keeps its layer.** The combined configuration names the layer and file of each entry, and receipts record the layer
  of each invocation that ran.

### Worked example

The central layer:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-config/v1",
  "deploy": {
    "pre": [{ "id": "freeze-check", "run": "./central/freeze-check.sh", "required": true }],
    "post": [{ "id": "audit", "run": "./central/audit.sh" }]
  }
}
```

The repository's `release.json`:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-config/v1",
  "central": { "version": "2.1.0", "hash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
  "deploy": {
    "pre": ["./scripts/login.sh"],
    "action": ["./scripts/deploy-generic.sh"],
    "post": ["./scripts/announce.sh"]
  }
}
```

The environment, `environments/production.json`:

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-environment/v1",
  "pre": [{ "id": "backup", "run": "./scripts/backup.sh" }],
  "apply": "./scripts/deploy-production.sh",
  "health": "./scripts/health.sh",
  "post": [{ "id": "smoke-report", "run": "./scripts/smoke-report.sh" }]
}
```

A deploy to `production` runs, in this order:

| # | Where | `id` | Runs | Layer |
| --- | --- | --- | --- | --- |
| 1 | stage `pre` | `freeze-check` | `./central/freeze-check.sh` | central |
| 2 | stage `pre` | `repository-1` | `./scripts/login.sh` | repository |
| 3 | stage `pre` | `backup` | `./scripts/backup.sh` | environment |
| 4 | `apply` action | `environment-production-1` | `./scripts/deploy-production.sh` | environment |
| 5 | `health` action | `environment-production-1` | `./scripts/health.sh` | environment |
| 6 | stage `post` | `smoke-report` | `./scripts/smoke-report.sh` | environment |
| 7 | stage `post` | `repository-1` | `./scripts/announce.sh` | repository |
| 8 | stage `post` | `audit` | `./central/audit.sh` | central |

The environment sets the action of a step, which is more specific than the repository's `deploy.action`, so
`./scripts/deploy-generic.sh` does not run for `production`. An environment that sets no action runs it.

### The central layer

The central layer is specified here and **not built: no sdlc program reads a central layer yet.**

- A central layer is a document of the release config schema, without a `central` member.
- A repository pins it in `release.json` with `central`: `version`, the version of the central layer, and `hash`, the sha256 of
  the bytes of that document as 64 lowercase hex characters. Both are required. A document whose hash differs is not used, and no
  stage starts.
- The central layer marks an entry as required with `"required": true` on an invocation object. A plain string cannot be marked,
  and `required` in a repository or environment entry is an error.
- A more specific layer may add entries around a required entry. It may not remove, replace or change it, leave it out of a run
  (`--skip`), or keep it from running, for example by setting an action for the phase that holds it or an `action` of a stage that
  drops the step that holds it. Such a configuration is an error.

### Which commit a stage reads

| Stage | Reads the configuration of |
| --- | --- |
| `release` | the tip of the primary branch that is released (`sourceCommit`) |
| `package`, `publish` | the release commit |
| `deploy` | the tip of the primary branch |

The central pin comes from the same commit. The stage receipt records the commit used in `configurationCommit`.

## Receipts

The release receipt of WI-0341 records that a release was made. **Stage receipts extend it**: each run of a stage (for `publish`,
of one destination; for `deploy`, of one environment) writes one receipt when it ends. They add to the release receipt and never
rewrite it. **Stage receipts are stored outside the release tree**: they are part of no commit of the release and of no working
tree. This contract does not define the release receipt or where it is stored.

A receipt belongs to a release that exists. A run of the `release` stage that stops before the release is created writes none; its
log records it.

### What a receipt holds

| Member | Meaning |
| --- | --- |
| `schema` | `https://schemas.handschuh.dev/sdlc/release-stage-receipt/v1` |
| `run` | the id of this run, 32 random hex characters |
| `release` | names the release, see below |
| `stage` | `release`, `package`, `publish` or `deploy` |
| `destination`, `environment` | required for `publish` and for `deploy` |
| `configurationCommit` | the commit whose configuration the run used |
| `result` | `success`, `failure` or `cancelled` |
| `startedAt`, `finishedAt` | UTC times |
| `files` | the files of the run, each with its `sha256` |
| `attempts` | each attempt of each invocation that ran: `phase`, `id`, `layer`, `attempt`, `outcome` (`success`, `failure`, `timeout` or `cancelled`), `step` when the invocation belongs to one, and optionally `exitCode` and `duration` |
| `overrides` | each override of the run: `overridden` and `reason` |

A built-in action that ran is recorded like an invocation, with the layer `built-in` and the name of its step as `id`.

**The members that name the release**, all required: `release.repository`, `release.version`, `release.commit`,
`release.tag.name` and `release.tag.object`.

### Overrides

An override is a choice a person makes for one run that departs from what the configuration and the rules of this contract would
do: leaving out an invocation (`--skip`), reading the configuration of another commit (`--config-from`), or going ahead although a
condition of the stage is not met. It needs a reason. `overridden` says what was overridden: `invocation <step>.<phase>.<id>`
(without `<step>.` for an invocation of the stage), `configurationCommit`, or the condition. What the configuration itself says,
such as `onFailure: warn`, is no override.

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-stage-receipt/v1",
  "run": "0123456789abcdef0123456789abcdef",
  "release": {
    "repository": "github.com/example/app",
    "version": "1.4.0",
    "commit": "0123456789abcdef0123456789abcdef01234567",
    "tag": { "name": "1.4.0", "object": "0123456789abcdef0123456789abcdef01234567" }
  },
  "stage": "publish",
  "destination": "downloads",
  "configurationCommit": "0123456789abcdef0123456789abcdef01234567",
  "result": "success",
  "startedAt": "2026-12-23T10:00:00Z",
  "finishedAt": "2026-12-23T10:05:00Z",
  "files": [
    {
      "name": "app-1.4.0.tgz",
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "location": "https://example.invalid/downloads/app-1.4.0.tgz"
    }
  ],
  "attempts": [
    { "step": "upload", "phase": "action", "id": "repository-downloads-1", "layer": "repository", "attempt": 1, "outcome": "success" }
  ],
  "overrides": [{ "overridden": "invocation upload.pre.lint", "reason": "The linter service is down." }]
}
```

### A shared store later

Version 1 of the format already allows one store for CI and several machines:

- **Identity without a path of the machine.** A receipt is identified by `release.repository` (the repository identifier, not a
  directory), `release.version`, `stage`, the destination or environment, and `run`. A store can use
  `<repository>/<version>/<stage>/<destination or environment>/<run>.json` as its key.
- **Kept apart.** Every run has its own random `run`, so two machines never write the same receipt. A written receipt is never
  changed.
- **Combined by reading.** The state of a release is all its receipts together: a destination is published, or an environment
  deployed, when a receipt of it has the result `success`. Two successful receipts for one destination that give one file name
  different hashes are a conflict, which is reported and never settled by overwriting.

`files[].location` says where a file was; it is information and never part of the identity.

### The release description

One document describes a release. The checks of WI-0343 and the invocations of every stage receive this one description, as the
`release` member of the event.

**Present at every point of a release**, and required: `schema`, `repository`, `branch` and `sourceCommit`.

The other members exist from a point of the `release` stage on. A description with `version` also has `previousRelease` and
`completedWorkItems`, and one with `commit` or `tag` has both and `version`.

| From | Members added | Meaning |
| --- | --- | --- |
| the start: stage `pre`, and `pre` and `action` of `check` | `schema`, `repository`, `branch`, `sourceCommit` | the repository identifier, the primary branch and its tip that is released |
| `post` of `check`, when `check` succeeded; so `pre` and `action` of `create` | `version`, `previousRelease` (`version`, `commit`, `source`: `tag` or `record`), `completedWorkItems` (`id`, `impact`: `major`, `minor`, `revision` or `null`) | the version and what it was computed from |
| `post` of `create`, when `create` succeeded; so `push` and everything after it | `commit`, `tag` (`name`, `object`) | the release commit and its annotated tag |
| `pre` of `push`, when pushing is on | `remote` | the Git remote the release goes to |

The `package`, `publish` and `deploy` stages run for a release that exists, so their description has every member up to `tag`,
and `remote` when the release was pushed.

## Places that accept names the schemas do not list

Every object of the seven schemas rejects a member it does not name, except:

- `publish.destinations`: keyed by destination names the user chooses (release config, and `publish` of a stage file);
- `deploy.environments`: keyed by environment names the user chooses (release config, and `deploy` of a stage file);
- `values` in the invocation output: the JSON an invocation returns for later steps;
- `previous[].values` in the event: that same JSON, carried to a later invocation.

## A configuration that uses every control

This `release.json` adds a check before `create`, replaces the action of one step (`release.push`) and the whole action of one stage
(`package`), and has an invocation (`alert`) with a time limit, a working directory, a secret variable, its failure effect, a
`post` condition and retries.

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/release-config/v1",
  "central": { "version": "2.1.0", "hash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
  "release": {
    "create": { "pre": [{ "id": "changelog", "run": "./scripts/check-changelog.sh" }] },
    "push": { "action": ["./scripts/push-mirrors.sh"] }
  },
  "package": {
    "retry": { "attempts": 2 },
    "action": [{ "id": "bundle", "run": ["./scripts/package.sh", "--all-platforms"], "timeLimit": 1800 }],
    "post": [
      {
        "id": "alert",
        "run": "./alert.sh",
        "timeLimit": 120,
        "workingDirectory": "scripts",
        "variables": [{ "name": "ALERT_URL" }, { "name": "ALERT_TOKEN", "secret": true }],
        "onFailure": "stop",
        "condition": "failure",
        "retry": { "attempts": 3, "delay": 10, "backoff": 2, "retryOn": [75, "timeout"] }
      }
    ]
  },
  "publish": {
    "destinations": {
      "downloads": { "upload": "./scripts/upload.sh", "verify": "./scripts/verify-upload.sh" }
    }
  },
  "deploy": {
    "post": ["./scripts/announce.sh"],
    "environments": {
      "staging": { "apply": "./scripts/deploy.sh staging", "health": "./scripts/health.sh staging" },
      "production": {
        "pre": [{ "id": "backup", "run": "./scripts/backup.sh", "onFailure": "stop" }],
        "retry": { "attempts": 1 },
        "apply": "./scripts/deploy.sh production",
        "health": "./scripts/health.sh production"
      }
    }
  }
}
```
