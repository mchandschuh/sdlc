import type { GroupHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';

export const HELP: GroupHelp = { kind: 'group', path: 'hook', summary: 'Run the checks that the Git hooks of an sdlc repository call.' };

/** `sdlc hook`: a facade group over Git hook checks; run bare, it prints its group help on stderr and exits 2. */
export default function createHookCommand(context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook',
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
