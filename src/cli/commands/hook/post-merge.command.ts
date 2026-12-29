import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { gitHookArguments, runGitHook } from '../../../core/git-hook-run.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'hook post-merge',
  summary: 'Run the Git post-merge hook of this installation, which reports a changed binding.',
  synopsis: '[<squash-flag>]',
  description: [
    'Runs the post-merge handler of the scripts/git_hooks.mjs of the installation this command belongs to (a bundle or a checkout) in the working directory with an empty standard input (Git gives this hook none), relays what it prints on standard output and standard error, and exits with its status. Git passes 1 as the argument for a squash merge, otherwise 0. The handler prints the post-merge reminder and, when .sdlc/binding.json differs between the commit before the merge and the commit after it, the binding-change notice, which names the checkout where a side of the change is one. The command exits 1 only when the handlers of this installation cannot run. The post-merge hook that `scripts/install.mjs --hooks` installs calls it through `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook post-merge` when the repository holds .sdlc/binding.json, so a repository runs the hooks of the bundle or checkout its binding names.',
  ],
  options: [],
  examples: ['sdlc hook post-merge 0'],
  exitStatuses: [
    { code: 0, description: 'The handler ran; a post-merge hook never refuses.' },
    { code: 2, description: 'An option is not recognized.' },
  ],
};

/**
 * `sdlc hook post-merge`: run the post-merge handler of the scripts/git_hooks.mjs of this installation (WI-0285). It takes the
 * arguments Git passes to the hook as positional arguments, so only unknown options are parse failures, and it keeps them as
 * text (`parse-numbers` off), because a commit id that is all digits must not be turned into a number.
 */
export default function createHookPostMergeCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook post-merge',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: (argv) => runGitHook('post-merge', gitHookArguments(argv, 'hook post-merge')),
    parseFailureExitCode: 2,
  };
}
