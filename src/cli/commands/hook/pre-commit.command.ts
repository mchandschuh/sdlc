import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { gitHookArguments, runGitHook } from '../../../core/git-hook-run.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'hook pre-commit',
  summary: 'Run the checks of the Git pre-commit hook of this installation.',
  synopsis: '@SYNOPSIS@',
  description: [
    'Runs the pre-commit handler of the scripts/git_hooks.mjs of the installation this command belongs to (a bundle or a checkout) in the working directory with an empty standard input (Git gives this hook none), relays what it prints on standard output and standard error, and exits with its status. The handler checks the staged change. The pre-commit hook that `scripts/install.mjs --hooks` installs calls it through `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook pre-commit` when the repository holds .sdlc/binding.json, so a repository runs the hooks of the bundle its binding pins.',
  ],
  options: [],
  examples: ['sdlc hook pre-commit'],
  exitStatuses: [
    { code: 0, description: 'The pre-commit handler accepts the staged change.' },
    { code: 1, description: 'The pre-commit handler refuses the staged change, or the hook handlers of this installation cannot run.' },
    { code: 2, description: 'An option is not recognized.' },
  ],
};

/**
 * `sdlc hook pre-commit`: run the pre-commit handler of the scripts/git_hooks.mjs of this installation (WI-0285). It takes the
 * arguments Git passes to the hook as positional arguments, so only unknown options are parse failures, and it keeps them as
 * text (`parse-numbers` off), because a commit id that is all digits must not be turned into a number.
 */
export default function createHookPreCommitCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook pre-commit',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: (argv) => runGitHook('pre-commit', gitHookArguments(argv, 'hook pre-commit')),
    parseFailureExitCode: 2,
  };
}
