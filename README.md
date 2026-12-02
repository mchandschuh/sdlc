# sdlc

Schema-first SDLC process definitions and, eventually, a CLI built on top of
[`langgraph-exec`](https://github.com/mchandschuh/langgraph-exec).

## Current seed

This repository contains the SDLC type system under [`schemas/`](./schemas) and
the initial TypeScript/ESM plumbing for the `sdlc` CLI. The implementation
follows the conventions from the `nodejs-cli-pattern` skill. The CLI is
intentionally a small runtime boundary: it currently exposes stable help and
version behavior while leaving command registration and application services
for later work.

The initial seed does **not** include the previous SDLC implementation, CLI,
tests, CUE definitions, generated output, or LangGraph runtime code. The
previous implementation remains at
`/home/michael/.cline/skills/sdlc` as a reference until the migration reaches a
later checkpoint.

## CLI plumbing

The package uses native ESM, TypeScript, and Yarn through Corepack:

```bash
yarn install
yarn build
node ./bin/cli.js --help
node ./bin/cli.js --version
yarn test

# After local registration:
sdlc --help
sdlc --version
sdlc work-item list --work-item WI-0001
sdlc task list --work-item WI-0001
```

The short aliases `-h` and `-v` are equivalent to `--help` and `--version`.
The launcher runs compiled JavaScript from `dist/`; local TypeScript execution
is available through `yarn dev`.

## Installation

```bash
node ./scripts/install.mjs --hooks                        # managed git hooks
node ./scripts/install.mjs --skill ~/.claude/skills/sdlc  # symlink SKILL.md
node ./scripts/install.mjs --no-agents                    # skip the ~/.claude/agents link
```

`--skill <dir>` (or `--skill=<dir>`) creates `<dir>/SKILL.md` as a symlink to
this repository's `SKILL.md`; see `SKILL.md` §7 for details.

Every run also links `~/.claude/agents` to this repository's `.claude/agents/`
(the sdlc agent definitions) unless `--no-agents` is given.

Every run also registers the Git repository it runs in, in the `repositories`
map of `~/.sdlc/config.json`, as `<directory name of the repository root>` =>
`<absolute repository root>`, keeping the rest of the file. A registered
repository can then be used from anywhere with `--repository <name>` as the first
argument, for example `sdlc --repository sdlc work-item new --title <title>
--authored-by <author> --from-repository <repository> --request <file>`; see
`SKILL.md` §2 and §7.

The schema set currently covers:

- work items and work-item assessments;
- task envelopes and task-specific intent/result contracts;
- requirements, references, evidence, and lifecycle vocabulary;
- research, decision, design, implementation, test-strategy, validation,
  review, rework, and delivery tasks; and
- classification and policy-review records.

## Planned direction

The future application will ship a default process catalog and allow repository
or user process directories to be registered, for example through a future
configuration mechanism such as:

```text
~/.sdlc/
./.sdlc/
```

Those processes will be YAML or JSON definitions consumed through the public
`langgraph-exec` package. The application layer will own process registration,
CLI interaction, work-item/task persistence, and status reporting; the process
definitions will own declarative topology and state flow.

That runtime and configuration surface is intentionally not part of this seed.

## Schema validation

The schemas are JSON Schema 2020-12 documents. Validate the complete tree with
the locally installed schema validator:

```bash
HOME="$PWD/.schema-validate-home" env -u SDLC_CONFIG schema-validate \
  --root schemas \
  $(find schemas -type f -name '*.schema.json' -print | sort)
```

The command points HOME at a directory that does not exist and removes
SDLC_CONFIG, so schema-validate does not load the home registry
(`~/.schema-validate/config.json`), which can list another checkout's `schemas`
directory and would make every schema `$id` a duplicate in a linked worktree.

Schema validation establishes static contract evidence only. It does not prove
runtime execution, provider availability, process completeness, persistence,
deployment, or production readiness.

## Runtime dependencies

sdlc installs, builds and runs from a clone of this repository alone, and from a copy of the built package in another
directory: nothing it needs at runtime is found in a sibling directory, on `PATH`, or in another checkout. Two pieces
of code that used to come from outside the package are vendored into it, and every package the runtime files import is
declared in `dependencies` of `package.json` (`yaml`, `yargs`, `simple-git` and `ajv`), so it resolves from the
package's own `node_modules`.

- **The schema validator** lives in `src/vendor/schema-validate/`, a copy of the library and CLI of the
  `schema-validate` package of the json-schema-authoring repository (without its tests). `yarn build` compiles it into
  `dist/vendor/schema-validate/`, and `bin/schema-validate.js` runs its CLI. `src/core/work-item-validation.ts` uses that
  launcher, found relative to the package root, for work-item, task and schema-document validation, and loads the
  vendored classes in process. It looks for no `schema-validate` on `PATH`; only the `SDLC_SCHEMA_VALIDATE` environment
  variable selects another executable. Its dependency `ajv` is declared in `dependencies`.
- **The configuration resolution** lives in `src/core/configuration-files.ts`: `ConfigError` and `resolveConfigJson`,
  with the helpers they call, taken from the `nodejs-common` repository. `src/core/configuration.ts` imports them, and
  `package.json` and `yarn.lock` no longer name that package.

Both were vendored instead of declared as dependencies for two reasons. Neither sibling repository commits its build
(`dist/` is gitignored in both), so a Git dependency on either one installs source that has not been compiled. And the
registry names `schema-validate` and `nodejs-common` belong to unrelated public packages, so a registry dependency by
name would install the wrong code. Vendoring leaves sdlc one self-contained repository, which `yarn install
--frozen-lockfile`, `yarn build` and `yarn test` handle without a sibling directory, and which a bundle can later
package.

The vendored copies are updated by hand. `src/vendor/schema-validate/VENDORED.md` names the source repository, the
commit the copy was taken at and the one change made to `cli/main.ts`; the header comment of
`src/core/configuration-files.ts` names the commit of the configuration code. To refresh a copy, replace the files with
those of the new source commit, reapply the listed differences, record the new commit in the same two places, and run
`yarn typecheck`, `yarn build` and `yarn test`.
