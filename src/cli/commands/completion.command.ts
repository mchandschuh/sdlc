import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { COMPLETION_SHELLS, renderCompletion, type CompletionShell } from '../completion.js';
import { registerDocumentedOptions } from '../help.js';
import { DiscoveryError } from '../../core/discovery.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'completion',
  summary: 'Print a shell completion script for sdlc.',
  synopsis: '<shell>',
  description: [
    'Prints, on standard output, a completion script for bash or zsh that completes the top-level commands, the subcommands of each command group and the documented options of each command. The script is generated from the same command catalog as sdlc --help, so it lists every command of the running bundle and no other; it completes no option value, id or work-item id. The command writes no file. Use it with: eval "$(sdlc completion bash)".',
    'A missing shell, a shell other than bash and zsh, or more than one argument is one line on standard error and exit status 1, with nothing on standard output.',
  ],
  options: [],
  examples: ['sdlc completion bash', 'sdlc completion zsh'],
  exitStatuses: [
    { code: 0, description: 'The completion script was printed.' },
    { code: 1, description: 'The shell is missing or not supported, or an option or argument is not recognized.' },
  ],
};

function isCompletionShell(value: string): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(value);
}

export default function createCompletionCommand(context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'completion',
    describe: HELP.summary,
    help: HELP,
    needsFullCatalog: true,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: (argv) => {
      const shells = (argv._ ?? []).slice(1).map(String);
      const shell = shells[0];
      if (shells.length !== 1 || shell === undefined || !isCompletionShell(shell)) {
        throw new DiscoveryError(`sdlc completion supports the shells ${COMPLETION_SHELLS.join(' and ')}: sdlc completion <${COMPLETION_SHELLS.join('|')}>`);
      }
      const catalog = context.helpCatalog?.();
      if (catalog === undefined) throw new DiscoveryError('sdlc completion needs the command catalog of the running sdlc, which only the sdlc command line provides.');
      console.log(renderCompletion(shell, catalog).replace(/\n$/u, ''));
      return 0;
    },
  };
}
