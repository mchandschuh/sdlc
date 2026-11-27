import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';

const USAGE = 'Usage: sdlc hook precommit <command>\n\nCommands:\n  sdlc hook precommit testCase  List staged test-case trace marker changes';

/** `sdlc hook precommit`: a facade group over pre-commit checks; it performs no check itself. */
export default function createHookPrecommitCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook precommit',
    describe: 'Git pre-commit hook checks',
    builder: (argv) => argv.usage('Usage: sdlc hook precommit <command>'),
    handler: () => {
      console.error(USAGE);
      return 2;
    },
    parseFailureExitCode: 2,
  };
}
