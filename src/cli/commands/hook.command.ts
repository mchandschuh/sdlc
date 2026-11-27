import type { SdlcCommandContext, SdlcCommandModule } from '../command-types.js';

const USAGE = 'Usage: sdlc hook <command>\n\nCommands:\n  sdlc hook precommit  Git pre-commit hook checks';

/** `sdlc hook`: a facade group over Git hook checks; it performs no check itself. */
export default function createHookCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook',
    describe: 'Git hook checks',
    builder: (argv) => argv.usage('Usage: sdlc hook <command>'),
    handler: () => {
      console.error(USAGE);
      return 2;
    },
    parseFailureExitCode: 2,
  };
}
