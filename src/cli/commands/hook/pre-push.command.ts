import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { gitHookArguments, runGitHook } from '../../../core/git-hook-run.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'hook pre-push',
  summary: 'Run the checks of the Git pre-push hook of this installation.',
  synopsis: '[<remote> <url>]',
  description: [
    'Runs the pre-push handler of the scripts/git_hooks.mjs of the installation this command belongs to (a bundle or a checkout) in the working directory relays what it prints on standard output and standard error, and exits with its status. The ref lines on standard input reach the handler when the remote name and URL are given and standard input is a pipe or a file; otherwise the handler gets an empty standard input. Git passes the remote name and URL as arguments and the refs to push as lines on standard input. A push the handler refuses exits 1 with its finding on standard error; the command also exits 1 when the handlers of this installation cannot run. The pre-push hook that `scripts/install.mjs --hooks` installs calls it through `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook pre-push` when the repository holds .sdlc/binding.json, so a repository runs the hooks of the bundle its binding pins.',
  ],
  options: [],
  examples: ['sdlc hook pre-push origin https://example.invalid/repository.git'],
  exitStatuses: [
    { code: 0, description: 'The pre-push handler accepts the push.' },
    { code: 2, description: 'An option is not recognized.' },
  ],
};

/**
 * `sdlc hook pre-push`: run the pre-push handler of the scripts/git_hooks.mjs of this installation (WI-0285). It takes the
 * arguments Git passes to the hook as positional arguments, so only unknown options are parse failures, and it keeps them as
 * text (`parse-numbers` off), because a commit id that is all digits must not be turned into a number.
 */
export default function createHookPrePushCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook pre-push',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: (argv) => runGitHook('pre-push', gitHookArguments(argv, 'hook pre-push')),
    parseFailureExitCode: 2,
  };
}
