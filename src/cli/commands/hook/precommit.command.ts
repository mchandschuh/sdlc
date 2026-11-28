import type { GroupHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';

export const HELP: GroupHelp = { kind: 'group', path: 'hook precommit', summary: 'Run the checks that the Git pre-commit hook calls.' };

/** `sdlc hook precommit`: a facade group over pre-commit checks; run bare, it prints its group help on stderr and exits 2. */
export default function createHookPrecommitCommand(context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook precommit',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => argv,
    handler: () => {
      console.error(context.renderHelp?.(HELP.path) ?? `Usage: sdlc ${HELP.path} <command> [options]`);
      return 2;
    },
    parseFailureExitCode: 2,
  };
}
