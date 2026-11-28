import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { repositoryInfo } from '../../../core/repository.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'repository info',
  summary: 'Find the Git repository that contains a path.',
  description: ['Prints the repository root and Git directory, or with --json the repository report including whether it is bare and its origin.'],
  options: [
    { name: 'path', type: 'string', placeholder: 'path', description: 'Existing path from which to search upward for a repository.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the JSON report.' },
  ],
  examples: [
    'sdlc repository info --path .',
    'sdlc repository info --path src/cli --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The repository was found.' },
    { code: 1, description: '--path is missing, given twice, or not found, no repository contains it, or an option or argument is not recognized.' },
  ],
};

export default function createRepositoryInfoCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'repository info',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.path)) throw new Error('Duplicate --path option.');
      if (typeof argv.path !== 'string' || argv.path.length === 0) throw new Error(renderUsage(HELP));
      const report = await repositoryInfo(argv.path);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`Repository: ${report.repositoryRoot}`);
        console.log(`Git directory: ${report.gitDir}`);
      }
      return 0;
    },
  };
}
