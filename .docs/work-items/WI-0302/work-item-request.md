---
title: "[cli] Discoverable command line: grouped top-level help, did-you-mean suggestions and shell completion"
priority: medium
authoredBy: claude-code
fromRepository: llm
---


# Observed need

`sdlc --help` lists 17 commands alphabetically in one flat list: the daily ones (`work-item`, `task`) sit among setup
(`bind`, `bootstrap`, `bundle`, `uninstall`), checks (`doctor`, `config`) and plumbing that only Git hooks call (`hook`).
A user who mistypes a command or subcommand gets `Unknown option` and the pointer `Run "sdlc --help"`, with no
suggestion (`src/cli/command-runner.ts`, the `fail` handler). There is no shell completion, although `work-item` has 17
subcommands. The user cannot discover the surface without reading `--help` of every group.

# Required behavior

1. `sdlc --help` lists the top-level commands in titled sections, in this order: Work (`work-item`, `task`, `question`),
   Setup (`bind`, `bootstrap`, `bundle`, `config`, `doctor`, `migrate`, `uninstall`, `unbind`, `use`), Inspect
   (`guidelines`, `ref`, `repository`, `stat`) and Internal (`hook`). A command that is in no section appears under a
   final section Other, so a new command is never hidden. Every command appears exactly once, with the same one-line
   summary as today. The sections come from one table in `src/cli/help.ts`; the command modules do not change.
2. When the command or subcommand a user typed is unknown and exactly one known command at that level is within edit
   distance 2 of it, the error also prints `Did you mean "<name>"?` on standard error. With no such command, or two or
   more at the same distance, the output is what it is today. The exit status is what it is today. The suggestion is
   never run.
3. `sdlc completion <shell>`, for `bash` and for `zsh`, prints on standard output a completion script for the top-level
   commands, the subcommands of each command group and the documented options of each command, generated from the same
   command catalog as `--help`, so it lists every command of the running bundle and no other. It writes no file. With an
   unknown shell, or none, it exits with status 1, one line on standard error that names the supported shells, and
   nothing on standard output. `eval "$(sdlc completion bash)"` is the documented way to use it.
4. Everything else about the output of `--help` is unchanged: the group help of each command group, the help of each
   command, and the options listing.
5. SKILL.md and README.md document the sections, the suggestion and the completion command.

# Scope limits

- No new group or category field on the command modules, no change to the shim, no dynamic completion of option values,
  ids or work-item ids, no `fish` or `powershell` script, no change to the `<collection>` entries of the group help, and
  no suggestion for an unknown option.
- No renamed or removed command.

# Proposed test cases

Ids are `<work item>-10000000_TC-<NAME>`. The new command is a CLI command, so the plan owns the pinned lists a new
command touches (`tests/command-discovery.test.ts`, `tests/cli-help.test.ts`, the golden help files under
`tests/fixtures/cli-help/`, and a contribution file of its own under `tests/support/cli-command-fixtures/`); these are
re-pins and carry no marker. Tests follow `tests/cli-help.test.ts` and the command fixtures.

| Name | Type / mode | Purpose | Steps | Expected outcome and pass criteria |
|------|-------------|---------|-------|------------------------------------|
| ROOT-SECTIONS | integration / executable | Positive case: covers 1. Fails a help that keeps the flat list, drops or duplicates a command, orders sections differently or lets a command change its summary. | Render the root help from the real command catalog. | Section headings Work, Setup, Inspect, Internal in that order; the commands of each section exactly as stated, alphabetical inside a section; every catalog command occurs exactly once; each summary equals the command's summary. |
| ROOT-OTHER | unit / executable | Boundary case: covers 1. Fails a table that hides a command it does not list. | Render the root help from a catalog that holds one extra command not in the table. | The extra command appears once under a final section Other, and no other section changes. |
| SUGGEST-ONE | integration / executable | Positive case: covers 2. Fails a command that never suggests, suggests at the wrong level, or runs the suggestion. | Run `sdlc bnd`, `sdlc work-itme list`, and `sdlc work-item lst`; for each, check that no command ran (no repository change). | Each prints the error as today plus exactly one line `Did you mean "bind"?`, `"work-item"?` and `"list"?` respectively, with the exit status of today. |
| SUGGEST-NONE | integration / executable | Negative case: covers 2. Fails a command that suggests something far or ambiguous. | Run `sdlc zzzzzz`; run a typo at distance 2 from two commands of the catalog fixture; run `sdlc work-item zzzzzz`. | The output and exit status equal those of today; no `Did you mean` line. |
| COMPLETION-BASH | integration / executable | Positive case: covers 3. Fails a script that lists a fixed set, omits a group's subcommands or is not valid bash. | Run `sdlc completion bash`; check it with `bash -n`; source it in a child bash and simulate completion after `sdlc `, `sdlc work-item `, and `sdlc bund`. | `bash -n` passes; the candidates are every top-level command, every `work-item` subcommand, and `bundle`; the script writes no file. |
| COMPLETION-ZSH | integration / executable | Positive case: covers 3. | Run `sdlc completion zsh`. | The text starts with `#compdef sdlc` and names every top-level command and every `work-item` subcommand. |
| COMPLETION-ERRORS | integration / executable | Negative case: covers 3. Fails a command that prints a script for an unknown shell or writes on stdout when it fails. | Run `sdlc completion`, `sdlc completion fish`, `sdlc completion bash zsh`. | Each exits 1 with one stderr line naming `bash` and `zsh`; stdout is empty. |
| DOCS | inspection | Positive case: covers 5. | Read the sections of SKILL.md and README.md about help and completion. | Each states the sections, the suggestion and the completion command. |
| GATES | operational | Covers 4 and the unchanged behavior: the full test suite, typecheck, build and `work-item validate` pass; the group and command help golden files other than the root and the new command's are unchanged. | Run the repository gates. | All exit 0 and `git diff --name-only -- tests/fixtures/cli-help` lists only the root, the group listing and the new command's files. |

# Owner decisions the plan records, it does not make

- The section assignment above, in particular `question` under Work and `hook` under Internal.
- Whether the `<collection>` entries in group help are noise to remove. They look like schema-backed collection
  commands, and a removal work item exists in the repository's tests, so this request leaves them alone.
