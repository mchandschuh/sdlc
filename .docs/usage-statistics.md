# Usage statistics for the sdlc CLI: research and plan

## Purpose

The sdlc tooling is used more and more. The request behind WI-0181 asks for a way to switch on usage
statistics, so that we can see:

- which sdlc commands are used, and how often;
- with which parameters;
- ideally, which stage and which agent of the sdlc process ran them.

The statistics should inform later decisions in this repository. The request asks for research on a
configurable toggle that enables them, both in this repository and in other repositories that use the
sdlc tooling.

This document is research and a plan only. Nothing it describes under "The planned statistics", "Reading
the statistics", "Toggle options" or "Implementation plan" exists yet. No statistics are collected, and no
toggle, configuration property or command has been added. Statements under "The tooling today" describe
the source on the WI-0181 context branch. Each names the file it comes from.

## Summary

- **What is recorded.** Every run of the sdlc CLI (`bin/cli.js`) would append one record:
  - the command path, such as `work-item validate`;
  - the names of the options given, with values only for options whose values are identifiers or come
    from a closed set;
  - the exit code, the duration and a unique record ID;
  - the stage and agent that ran it, taken from the orchestrator's claim for the work item whose branch is
    checked out. A Git hook or the state script that starts the CLI would be recorded as the caller,
    keeping the stage and agent of that claim when there is one. A person outside the agent process
    would be recorded with no stage and no agent.
- **Where.** Records would go to an append-only file in the repository's Git common directory. It is
  shared by the main checkout and every worktree, and nothing in it is ever committed.
- **How it is read.** A planned read-only command, `sdlc usage report`, would count the records by
  command, option, stage, agent and exit code over a time window. It would also read every registered
  repository at once.
- **Toggle.** The recommended toggle is a setting in each clone's local Git configuration,
  `sdlc.usageStatistics`. It is off unless set to `true`, and the installer would gain an option that
  sets it. The setting is local to each clone and is never committed. It works the same in this repository
  and in every other repository, and needs no change to the sdlc configuration schema. Three alternatives
  are compared below: a property in `~/.sdlc/config.json`, a committed file in the repository, and an
  environment variable.

## The tooling today

### How the CLI runs a command

- `bin/cli.js` calls `main(process.argv.slice(2))` from `src/cli/main.ts` and sets the process exit code
  to its result.
- `main` does three things:
  - it removes a leading `--repository <name>` (`selectRepository` in `src/core/repository-selection.ts`);
  - it reads the `version` of the package's `package.json`;
  - it hands the remaining arguments to `runDiscoveredCommands` (`src/cli/command-runner.ts`).
- `runDiscoveredCommands` builds a strict yargs parser from the discovered command modules. It runs the
  handler of the command that matches, and returns its exit code. On a parse failure it prints the
  message, and no handler runs.
- Each command module declares help metadata (`CommandHelp` in `src/cli/command-types.ts`). Each option
  of that metadata (`HelpOption`) has a long name, a type (`string`, `boolean` or `number`), a
  placeholder, a description, required and default markers, and a `repeatable` marker. Nothing in it says
  whether the option's value may be recorded.
- The CLI keeps no record of its own invocations: nothing in `src/cli/main.ts` or
  `src/cli/command-runner.ts` writes one.

### Who runs the CLI

- **Agents.** The sdlc agents run it through Claude Code's Bash tool. Each agent's guard hook
  (`.claude/hooks/sdlc-agent-guard.mjs`) splits every Bash command line into Git, sdlc and state-script
  calls (`toolCalls`). It treats a call as an sdlc call when the command word is `sdlc` or a word ends in
  `bin/cli.js`. The guard logs only the calls it blocks, as `guard-block` events.
- **Git hooks.** The pre-commit handler of the Git hook dispatcher (`scripts/git_hooks.mjs`) runs
  `node <sdlc>/bin/cli.js work-item validate --work-item <ID> --json` and `hook precommit testCase` as
  child processes.
- **The state script.** `sdlc-orchestrator-state.mjs validate` runs
  `<sdlc>/bin/cli.js work-item validate --work-item <ID> --json`. See its usage text in
  `.claude/scripts/sdlc-orchestrator-state.mjs`.
- **People**, at a terminal.
- **The repository's own tests.** Some start `bin/cli.js` in temporary repositories, for example
  `tests/git-hooks.test.ts`, which runs `work-item start` and `work-item new` in one with `HOME` set to a
  temporary directory.

### Where stage and agent exist today

- **Prompt header.** The dispatch classification builds each agent's prompt
  (`buildPrompt` in `.claude/scripts/sdlc-dispatch-preview.mjs`). It starts with the lines `Repository:`,
  `Primary branch:`, `Work item:` and `Stage:`, followed by `Round:` when the stage has a round. The
  steward's prompt has `Stage: steward` and no `Work item:` line.
- **Claims.** Before it starts an agent, the dispatcher claims the work item
  (`.claude/agents/sdlc-claude-entry.md`, dispatch cycle step 2a). The command is
  `sdlc-orchestrator-state.mjs claim --work-item <ID> --stage <stage> --agent <agent> [--round <n>]`.
  - It writes `sdlc-orchestrator/claims/<ID>.json` in the repository's Git common directory, with
    `workItemId`, `stage`, `agent`, `round` when given, `entryPid`, `at` and the configuration in force
    (`claim` in `.claude/scripts/sdlc-orchestrator-state.mjs`).
  - The steward's claim uses `steward` in place of a work item ID.
  - The dispatcher releases the claim when the agent finishes (dispatch cycle step 3a). A work item has at
    most one claim: a second claim is refused with exit 2.
- **Locks.** `lock --name <integrator|main-checkout|steward> --owner <agent> [--work-item <ID>]` records
  the owning agent and work item of a lock. The layout comment of
  `.claude/scripts/sdlc-orchestrator-lib.mjs` describes the lock directories.
- **Guard hook input.** The guard's hook input names the calling agent in `agent_type` (`decide` in
  `.claude/hooks/sdlc-agent-guard.mjs`).
- **The CLI sees none of these for its own invocation.** No file under `src/` reads a claim, the
  orchestrator state directory `sdlc-orchestrator/` or a prompt. The only orchestrator state the CLI
  reads is the owner record of the planner and integrator lock directories, which `sdlc work-item
  dispatch` reports (`lockOwner` in `src/core/work-item-dispatch.ts`). The CLI reads no environment
  variable that names a stage or an agent. The stage and agent of an invocation are therefore unknown to
  the CLI today.

### Usage-like data that exists today

- **The orchestrator event log.**
  - `sdlc-orchestrator/events.jsonl` in the Git common directory is an append-only, best-effort log
    (`logEvent` in `.claude/scripts/sdlc-orchestrator-lib.mjs`).
  - It is written by the state script, with events such as `claim`, `gate-start` and `gate-end`, and by
    the guard (`guard-block`). The dispatcher adds `agent-finished` events through the state script's
    `event` command, and `scripts/launch.mjs` writes `entry-started` and `entry-stopped` events.
  - It records no sdlc CLI invocations.
- **Agent run usage.**
  - `sdlc-orchestrator-state.mjs usage` (`.claude/scripts/sdlc-run-usage.mjs`, from WI-0096) builds one
    record per agent run from Claude Code's subagent transcripts. Each record holds tokens, duration,
    turns, agent, stage, round and work item.
  - It sums them per agent, stage and work item, and it is read-only.
  - It counts agent runs, not CLI commands, and keeps no history of its own.

### Configuration today

- **The CLI configuration.** `resolveSdlcConfig` (`src/core/configuration.ts`) merges up to three
  `config.json` layers through `nodejs-common`'s `resolveConfigJson`, each over the one before:
  1. `<sdlc checkout>/.config/config.json`;
  2. `~/.sdlc/config.json`;
  3. `config.json` in the directory named by `SDLC_CONFIG`.

  The layers have no per-repository part.
- **Unknown properties fail.** `assertConfig` accepts only `schema`, `repositoryRoot`,
  `schemaRegistryRoot` and `repositories`, and throws `Unsupported sdlc config property: <name>` for any
  other. `schemas/sdlc-config/v1/sdlc-config.schema.json` has `additionalProperties: false` at its root.
  - Every command except `repository info` and `hook precommit testCase` resolves this configuration,
    through `src/core/operative-root.ts`, and so does a leading `--repository`.
  - A property that an sdlc version does not know therefore makes most of that version's commands fail.
- **The installer and the registry.** `scripts/install.mjs` writes
  `repositories[<basename of the repository root>]` into `~/.sdlc/config.json`. It keeps every other
  property of that file.
- **Orchestrator configuration.** It is separate from the CLI configuration: `.claude/sdlc-orchestrator.json`
  of the sdlc checkout, then that of the target repository, then `launch.mjs` options (the header of
  `.claude/scripts/sdlc-orchestrator-lib.mjs`). The orchestrator scripts read it; the CLI does not.
- **A precedent for a per-clone setting.** The pre-push handler reads `sdlc.releasePolicy` with
  `git config --local --type=bool --get sdlc.releasePolicy` (`releasePolicyDisabled` in
  `scripts/git_hooks.mjs`).
- **The guard blocks agents' `git config` writes.** The guard blocks every agent's Bash command that
  writes the shared repository's Git configuration (`checkSharedConfig` and `SHARED_CONFIG_REASON` in
  `.claude/hooks/sdlc-agent-guard.mjs`). It finds such writes by parsing the command line. Its header
  calls it a best-effort backstop that does not analyse shell redirection, indirect writes or scripts
  that call Git.
- **The binding.** In another repository, the installer commits `.sdlc/version.json` and the
  `.sdlc/scripts/*.mjs` entry scripts (`installBinding` and the usage text in `scripts/install.mjs`). In
  the sdlc repository itself the binding is `self`, and this repository has no `.sdlc/` directory.

## The planned statistics

### What counts as an invocation

- One record per process run of the sdlc CLI, that is one call of `main` in `src/cli/main.ts`, in a
  repository where the toggle is on. A request for help or the version, a parse failure and an unknown
  command each count too.
- Commands of the state script (`sdlc-orchestrator-state.mjs ...`), `launch.mjs`, the dispatch preview
  and the Git hook dispatcher are not sdlc CLI commands, and are out of scope. The orchestrator event log
  already records the state changes they make. A CLI process that one of them starts is in scope, and is
  recorded with that caller (below).

### The record

Each invocation appends one JSON line. Its fields:

| Field | Content |
| --- | --- |
| `schema` | The record's schema ID, for example `https://schemas.handschuh.dev/sdlc/usage-command/v1`. |
| `id` | A random UUID, unique per invocation. |
| `at` | The start time, as an ISO 8601 UTC timestamp. |
| `durationMs` | Milliseconds from the start of `main` to its result. |
| `sdlcVersion` | The `version` of the package's `package.json`, which `main` already reads. |
| `command` | The command path of the matched command module, for example `work-item new edit`. It is `null` when no command module matched. |
| `outcome` | `ran`, `parse-failed`, `help`, `version` or `unknown-command`. |
| `exitCode` | The exit code `main` returns. |
| `options` | One entry per known option given: `name`, `count`, and `values` when the option's values may be recorded (see "Parameters"). |
| `unknownOptions` | The number of options the parser rejected. Their names are not recorded. |
| `positionals` | The number of positional arguments. |
| `repositoryOption` | `true` when a leading `--repository <name>` selected the repository. |
| `checkout` | `main` or `worktree`. |
| `branchKind` | `primary`, `context`, `planning`, `other` or `detached`. |
| `caller` | `kind` (`agent`, `git-hook`, `state-script` or `none`), `agent`, `stage`, `round`, `workItemId` and `source` (`claim`, `lock`, `environment` or `null`). |

An example line, wrapped here for reading:

```json
{"schema":"https://schemas.handschuh.dev/sdlc/usage-command/v1","id":"6f1c0d52-9a7e-4f43-8b0e-2d7c4b1e9a10",
 "at":"2026-11-30T20:46:18.704Z","durationMs":412,"sdlcVersion":"0.12.0","command":"work-item validate",
 "outcome":"ran","exitCode":0,"options":[{"name":"work-item","count":1,"values":["WI-0181"]},
 {"name":"json","count":1,"values":[true]}],"unknownOptions":0,"positionals":0,"repositoryOption":false,
 "checkout":"worktree","branchKind":"context","caller":{"kind":"agent","agent":"sdlc-implementer",
 "stage":"implement","round":null,"workItemId":"WI-0181","source":"claim"}}
```

### Parameters

The request asks to see which parameters are used. Some option values are free text or paths, for
example the title and body of a request, a request file, or a repository root. So the record keeps the
use of every option, and the value of only some.

- **Names, always.** Every known option given is recorded by the long name its help metadata declares.
  An alias is recorded under that name: `-h` is recorded as `help`. Each option also gets the number of
  times it was given.
- **Values, only when the option allows it.** A value is recorded only when the option's help metadata
  marks it recordable. `HelpOption` would get a new optional marker for that.
  - Boolean and number options may be marked.
  - A string option may be marked only when its values are identifiers or come from a closed set, for
    example `--work-item`, `--task` and `--priority`.
  - At write time, each recorded value is checked against the shape its marker declares. A value that does
    not match is recorded as `null`.
- **Never recorded.** The values of unmarked options, such as `--title`, `--request`, `--file`,
  `--repository-root` and `--ref`, are never recorded; only their names and counts are. Neither are the
  names of unknown options, the positional arguments, or the `--repository` name.

### Counting how often a command is used

- Each line is one invocation. The number of times a command was used in a period is the number of lines
  with that `command` whose `at` falls in the period.
- `id` makes every line distinct, so a line copied twice, for example when records are later imported into
  a shared store, can be dropped without miscounting.
- `outcome` and `exitCode` separate successful runs from parse failures and failing runs, so a command
  that is often mistyped or often fails can be seen.

### Stage and agent under the sdlc agent process

The CLI would find its caller from the orchestrator state of the repository. No agent has to report
anything. The rules, in order:

1. **An environment marker.** When `SDLC_USAGE_CALLER` is set (see "Outside the agent process"), it
   decides the `kind`. The rules below still look for the work item.
2. **A claim for the checked-out branch.** The CLI reads the branch checked out in the working directory
   the command runs in.
   - A planning branch `<ID>-planning` or a context branch `<ID>-<slug>` names a work item.
   - When `sdlc-orchestrator/claims/<ID>.json` exists, its `agent`, `stage` and `round` are recorded,
     with `source: claim` and `kind: agent`.
   - The dispatcher claims a work item before it starts the agent and releases the claim after the agent
     ends, and a work item has at most one claim. So the claim names the agent that runs in that
     worktree.
3. **A lock in the main checkout.** The main checkout is on the primary branch, which names no work item.
   There the holder of the main-checkout lock, otherwise of the integrator lock, gives the agent and work
   item (`source: lock`). The stage comes from that work item's claim.
4. **Otherwise none.** `agent`, `stage`, `round` and `workItemId` are `null`. This includes the steward,
   whose claim names no branch. Recording the steward is an open question (below).

This needs no change to the agents, the prompts or the dispatcher. The CLI would read the claims and the
main-checkout lock, which it does not read today; today it reads only the planner and integrator lock
owner records, for `sdlc work-item dispatch`.

### Outside the agent process

- **A person at a terminal**, or any caller without a claim or lock: `caller.kind` is `none`, and
  `agent`, `stage`, `round` and `workItemId` are `null`.
- **A Git hook.** The Git hook dispatcher would set `SDLC_USAGE_CALLER=git-hook:<hook name>` in the
  environment of the CLI processes it starts. The record then has `kind: git-hook`, and keeps the work
  item, agent and stage found by the claim rule. A pre-commit run by an agent's commit is therefore
  attributed to that agent, and marked as coming from a hook.
- **The state script.** `sdlc-orchestrator-state.mjs validate` would set
  `SDLC_USAGE_CALLER=state-script:validate` in the same way.
- **The repository's tests.** They start the CLI in temporary repositories that never have the toggle set,
  so nothing is recorded (see the recommended toggle).

### Where the records are kept

- **The file.** Records are appended to `sdlc-usage/commands.jsonl` in the repository's Git common
  directory, beside `sdlc-orchestrator/`.
  - The main checkout and every worktree share that directory, so all of a clone's invocations land in one
    file.
  - It is outside every working tree, so nothing is ever staged or committed.
  - Removing the clone removes it.
- **Writing.** Each record is one `appendFile` of one line, written after the command has finished.
  - Writing is best effort, like `logEvent`: a failure to read the toggle, find the caller or append the
    line is ignored.
  - It never changes the command's output, exit code or duration as reported.
- **Not a store design.** The record is defined independently of where it is kept. WI-0239, which is
  planned and not complete, designs a store for agent metrics that is meant to leave room for these
  records. If that store is adopted, an importer can copy these lines into it, keyed by repository ID and
  `id`, without changing the record.

### What is never recorded

- The values of unmarked options, positional arguments and the `--repository` name.
- Command output, standard error, and file contents.
- Environment variables other than `SDLC_USAGE_CALLER`.
- The user name, the host name, and absolute paths.

## Reading the statistics

A planned read-only CLI command, `sdlc usage report`, would read the file of the selected repository and
print counts:

```text
sdlc usage report [--since <date>] [--until <date>] [--by command|option|stage|agent|caller|exit-code ...]
                  [--command <path>] [--all-repositories] [--json]
```

- **Counts.** Without `--by` it prints one row per command: the invocations, the failing ones
  (`exitCode` not 0), the parse failures, and the median and 90th-percentile duration. Each `--by` adds a
  grouping, for example `--by command --by stage` or `--by option --command "work-item new"`.
- **Time window.** `--since` and `--until` bound `at`. Without them, the report covers the whole file.
  Given the same file and the same bounds, the output is the same, sorted by count and then by name.
- **Other repositories.** `--repository <name>`, which exists today, would select another registered
  repository's file. `--all-repositories` would read the file of every repository in the `repositories`
  map of `~/.sdlc/config.json` and add a repository column.
- **JSON output.** `--json` prints the same counts with a response schema, for scripts and a later
  dashboard.
- **Without the command.** The file is plain JSON Lines, so tools such as `jq` can read it too.

Questions the report answers, and the decisions it informs:

| Question | Report | Decision it informs |
| --- | --- | --- |
| Which commands are used, and which never are? | `--by command` over a long window | Remove or merge unused commands; put work into the most used ones. |
| Which options are used? | `--by option --command <path>` | Drop unused options; make common combinations the default. |
| Which stage and agent use which command? | `--by stage --by agent --by command` | Tune agent definitions and SKILL.md, for example where an agent calls `work-item validate` many times. |
| Which commands are mistyped or fail? | `--by command --by exit-code` and `outcome: parse-failed` | Improve help, option names and error messages. |
| How much do hooks and the state script call the CLI? | `--by caller` | Find repeated validation that a cache or a cheaper check could replace. |
| Which commands are slow? | duration percentiles per command | Find performance work worth doing. |

## Toggle options

The toggle has to:

- be off unless someone turns it on;
- work the same way in this repository and in every other repository that uses the sdlc tooling;
- never put usage data into a commit.

Four options were compared.

### Option 1: a setting in the clone's local Git configuration

- **Where it is set.** `git config --local sdlc.usageStatistics true` in the repository, or a new
  installer option `install.mjs --usage-statistics on|off` that runs it. It is stored in the clone's
  `.git/config`, which the main checkout and every worktree share.
  - The CLI would read it once per invocation with
    `git config --local --type=bool --get sdlc.usageStatistics`, as the pre-push handler reads
    `sdlc.releasePolicy`.
  - Any value other than `true` leaves statistics off.
- **In this repository.** Run the command or the installer option once in the clone. Every later
  invocation in the main checkout or any worktree is recorded.
- **In another repository.** The same command or installer option in that repository's clone. Each clone
  decides for itself; nothing is committed.
- **Pros:**
  - It is per repository and per clone, as the request asks, and it is off by default.
  - Nothing is committed, neither the setting nor the data.
  - All worktrees of a clone share it.
  - It follows the `sdlc.releasePolicy` precedent.
  - The agent guard already blocks an agent's `git config` command that would change it.
  - No change to the sdlc configuration schema, so an older sdlc version on the same machine is not
    affected.
  - Temporary repositories made by tests never have it, so test runs record nothing.
- **Cons:**
  - Each invocation starts one more Git process, even when statistics are off.
  - The setting is invisible in the repository and in `launch.mjs --print-config`.
  - A second clone of the same repository has to be enabled again.
  - It cannot switch statistics on for every repository at once.

### Option 2: a property in the sdlc CLI configuration

- **Where it is set.** A new property in `~/.sdlc/config.json`, or in another configuration layer. For
  example, `usageStatistics: { enabled: false, repositories: { "<name>": true } }`, keyed by the
  registered repository names, or set for all repositories at once.
- **In this repository.** Set `repositories["sdlc"]` (the registered name) to `true`, or `enabled` to
  `true`.
- **In another repository.** Set its registered name in the same file. The repository must be
  registered, which the installer already does.
- **Pros:**
  - One file switches statistics on for one repository, several or all.
  - The CLI already reads this file, so no extra process is needed.
  - The installer already maintains the file.
  - Nothing is committed.
- **Cons:**
  - `assertConfig` and the configuration schema reject unknown properties. Both have to change, and
    while the new property is in the file, an sdlc version without that change fails most commands.
  - Repositories with the same directory name share one registry entry, so they cannot be told apart.
  - The CLI configuration has no per-repository layer, so the property has to name repositories.
  - When `enabled` is on for all repositories, every test that starts the CLI with the real `HOME`
    would record into its temporary repository. Tests such as `tests/git-hooks.test.ts` set `HOME` to a
    temporary directory, but every such test would have to.

### Option 3: a committed file in the repository

- **Where it is set.** A committed file such as `.sdlc/usage-statistics.json` (`{ "enabled": true }`)
  in the repository's working tree, beside the binding.
- **In this repository.** Commit the file. This repository has no `.sdlc/` directory, so the commit
  creates one.
- **In another repository.** Commit the file there, on its primary branch, for example through a new
  installer option that commits it as the binding is committed.
- **Pros:**
  - Visible and reviewed, with a history in Git.
  - Every clone, worktree and contributor uses the same setting.
  - It sits next to the version pin, which already binds the repository to the sdlc tooling.
- **Cons:**
  - One contributor's choice applies to every clone and every contributor, including people who did not
    agree to be counted.
  - Turning it on or off needs a commit on the primary branch.
  - A branch cut before the commit has a different value from one cut after it.
  - The CLI reads no configuration from the target repository today: its layers are in the sdlc
    checkout, the home directory and `SDLC_CONFIG`.
  - It commits a setting about metrics, against a principle of WI-0239's request: nothing about metrics
    is committed.

### Option 4: an environment variable

- **Where it is set.** `SDLC_USAGE_STATISTICS=1` in the environment of the process that runs the CLI:
  the shell profile, the terminal, or the environment from which `launch.mjs` starts Claude Code.
- **In this repository.** Export it before starting the session. CLI processes started from that
  session inherit it, Git hooks included, unless something clears the environment.
- **In another repository.** The same. The variable does not depend on the repository, so it applies to
  every repository used from that environment.
- **Pros:**
  - Easy to set and to unset for one session.
  - No file and no schema change.
  - No extra process.
- **Cons:**
  - It is not per repository.
  - It is easy to lose, for example in a new terminal or a cron job, so the statistics have gaps that are
    hard to see.
  - Test runs inherit it, unless every test clears it.
  - It is hard to tell later whether statistics were on.

### Side by side

| | 1 Git local config | 2 CLI config property | 3 Committed file | 4 Environment variable |
| --- | --- | --- | --- | --- |
| Per repository | yes, per clone | yes, by registered name | yes, every clone | no |
| Off by default | yes | yes | yes | yes |
| Committed | nothing | nothing | the setting | nothing |
| Schema change | none | sdlc-config schema and `assertConfig` | a new file schema | none |
| Cost per invocation | one Git process | none | one file read | none |
| How it is changed | `git config`, which the guard blocks in an agent's command line | an edit of a file outside the repository | a commit on the primary branch | the environment of a session |
| Test runs affected | no | only when `enabled` is on and the home layer is not isolated | no | yes, unless cleared |

## Recommendation

Adopt **option 1**, a `sdlc.usageStatistics` setting in the clone's local Git configuration, set through
a new installer option. Reasons:

1. **It matches the request.** It is a toggle per repository, and works the same in this repository and
   in every other repository that uses the sdlc tooling: there is no sdlc-repository special case, unlike
   option 3, where this repository needs a `.sdlc/` directory it does not have.
2. **Nothing about statistics is committed**, neither the data (in the Git common directory) nor the
   setting. A contributor's statistics stay on their own clone.
3. **It breaks nothing that runs today.** The sdlc configuration schema and `assertConfig` stay
   unchanged, so an older sdlc version that reads the same `~/.sdlc/config.json` keeps working. Tests in
   temporary repositories record nothing.
4. **It has a precedent and a guard.** `sdlc.releasePolicy` is read the same way, and the guard already
   blocks an agent's `git config` command that writes the shared repository's Git configuration. The
   guard is a best-effort backstop, not a sandbox: its header says it does not analyse shell redirection,
   indirect writes or scripts that call Git. So it makes it unlikely, not impossible, that an agent
   switches off the statistics about itself.
5. **Its cost is small.** One `git config` process per invocation. Most commands already start Git
   processes: `resolveRepositoryRoot` (`src/core/repository-root.ts`) runs `git rev-parse`. If
   measurement shows it matters, option 2 can be added later as a machine-wide default, without changing
   the record.

`SDLC_USAGE_STATISTICS=0` (option 4, reduced to an off switch) is also recommended as a per-process
override. It lets a person or a test switch the statistics off for one run, whatever the Git setting
says.

## Implementation plan

The follow-up changes, in order. Each is its own work item, filed through the normal request process; this
document files none.

1. **Record schema.** Add the record schema (`schemas/sdlc-usage-command/v1/`), with the fields of "The
   record" and the caller rules.
2. **Recordable values.** Add an optional marker to `HelpOption` in `src/cli/command-types.ts` that makes
   an option's values recordable, with the value shape it allows. Mark `--work-item`, `--task`,
   `--priority` and the boolean and number options. Extend the help coverage test so every option is
   either marked or deliberately left unmarked.
3. **Recording in the CLI.**
   - Have `runDiscoveredCommands` report the matched command path and the outcome to `main`.
   - Add a module, for example `src/core/usage-statistics.ts`, that reads the toggle and the override,
     finds the caller from the claims and locks, builds the record and appends it, best effort.
   - Call it from `main` after the command has finished.
   - Tests use temporary repositories with and without the setting. They prove that output and exit codes
     are unchanged, that unmarked values never appear, and that a failing write is ignored.
4. **Caller markers.** Set `SDLC_USAGE_CALLER` in the environment of the CLI processes that
   `scripts/git_hooks.mjs` and `sdlc-orchestrator-state.mjs validate` start.
5. **Installer option.** Add `install.mjs --usage-statistics on|off`. It sets or unsets
   `sdlc.usageStatistics` in the local Git configuration, and reports it as a `usageStatistics` entry of
   the installer's JSON report. Without the option, the setting is left as it is. The installer calls Git
   itself, which the guard does not analyse, so the guard gets a rule that blocks agents from running
   `install.mjs --usage-statistics`.
6. **Read command.** Add `sdlc usage report`, as outlined in "Reading the statistics", with its help
   metadata, golden help file, characterization rows and response schema.
7. **Documentation.** Describe the toggle, the record and the report in SKILL.md and the README, and say
   in the installer's help that statistics stay local and are off by default.

## Open questions

- **The steward and the dispatcher.** Neither is found by the claim rule: the steward's claim names no
  branch, and the dispatcher holds no claim. Should they set `SDLC_USAGE_CALLER` themselves, or stay
  `null`?
- **Retention.** Should the file be rotated, for example by month, or capped in size? A clone where the
  dispatcher runs all day adds a line for every CLI call of every agent and hook.
- **The guard's `agent_type`.** The guard hook sees the calling agent of every Bash call. It could
  cross-check the claim rule, for example by logging the sdlc calls it allows, as it logs the calls it
  blocks.
- **WI-0239.** When the agent metrics design of WI-0239 is complete, decide whether these records move
  into its store, and whether its machine-level settings should also offer option 2 as a default.
