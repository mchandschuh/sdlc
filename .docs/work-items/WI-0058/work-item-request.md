# BUG: command handlers run after argument parse failures

## Details

The CLI command runner still runs a command's handler after yargs reports a parse failure. The process exits
1, but the handler's side effects have already happened. Reproduced on master b04d1c8 in a temporary
repository:

    sdlc work-item new --title x --bogus
    Unknown option: --bogus
    Created WI-0001 in .docs/work-items/WI-0001/work-item-request.md (cbd58db...)
    exit=1

master advanced with the commit `WI-0001: request: x` even though the command failed.

Fix the shared runner (src/cli/command-runner.ts) so no command handler runs when argument parsing fails
(unknown options, extra positionals, missing required options, type errors). Every command must exit non-zero
with the parse error and perform no mutation. Cover mutating commands (work-item new, work-item start, ref
migrate-*) and representative read-only commands.
