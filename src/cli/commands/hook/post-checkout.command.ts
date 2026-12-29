import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { gitHookArguments, runGitHook } from '../../../core/git-hook-run.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'hook post-checkout',
  summary: 'Run the Git post-checkout hook of this installation, which reports a changed binding.',
  synopsis: '[<previous> <new> <flag>]',
  description: [
    'Runs the post-checkout handler of the scripts/git_hooks.mjs of the installation this command belongs to (a bundle or a checkout) in the working directory with an empty standard input (Git gives this hook none), relays what it prints on standard output and standard error, and exits with its status. Git passes the previous and the new commit and a flag that is 1 for a branch checkout. When .sdlc/binding.json differs between the two commits the handler prints the binding-change notice, which names the checkout where a side of the change is one. The command exits 1 only when the handlers of this installation cannot run. The post-checkout hook that `scripts/install.mjs --hooks` installs calls it through `${SDLC_HOME:-$HOME/.sdlc}/bin/sdlc.mjs hook post-checkout` when the repository holds .sdlc/binding.json, so a repository runs the hooks of the bundle or checkout its binding names.',
  ],
  options: [],
  examples: ['sdlc hook post-checkout 1111111 2222222 1'],
  exitStatuses: [
    { code: 0, description: 'The handler ran; a post-checkout hook never refuses.' },
    { code: 2, description: 'An option is not recognized.' },
  ],
};

/**
 * `sdlc hook post-checkout`: run the post-checkout handler of the scripts/git_hooks.mjs of this installation (WI-0285). It takes the
 * arguments Git passes to the hook as positional arguments, so only unknown options are parse failures, and it keeps them as
 * text (`parse-numbers` off), because a commit id that is all digits must not be turned into a number.
 */
export default function createHookPostCheckoutCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook post-checkout',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: (argv) => runGitHook('post-checkout', gitHookArguments(argv, 'hook post-checkout')),
    parseFailureExitCode: 2,
  };
}
