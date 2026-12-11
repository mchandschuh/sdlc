import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions } from '../help.js';
import { unbindRepository } from '../../core/repository-bind.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'unbind',
  summary: 'Remove the sdlc binding of the repository.',
  synopsis: '[--help]',
  description: [
    'Removes .sdlc/binding.json of the repository that holds the working directory in one commit on main or master, and registers the repository under the identity it has without a binding. A repository without a committed binding gets no commit. The command refuses with one line on standard error, and changes nothing, on a branch other than main or master, on a detached HEAD, and with uncommitted changes to .sdlc/binding.json. It changes no PATH, no shim in <home>/bin and no terminal: after it, scripts/init.mjs refuses in the repository, and a terminal that registered <home>/bin keeps it on its PATH until `init.mjs --remove` is evaluated or the terminal ends.',
  ],
  options: [],
  examples: ['sdlc unbind'],
  exitStatuses: [
    { code: 0, description: 'The binding was removed (one commit) or the repository had none.' },
    { code: 1, description: 'A refusal listed above applies, or an option or argument is not recognized.' },
  ],
};

export default function createUnbindCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'unbind',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async () => {
      const result = await unbindRepository(process.cwd());
      console.log(result.status === 'committed' ? `removed .sdlc/binding.json in commit ${result.commit}` : 'this repository has no committed .sdlc/binding.json; nothing to commit');
      return 0;
    },
  };
}
