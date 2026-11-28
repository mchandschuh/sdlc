import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { DiscoveryError, statTrackedPath } from '../../core/discovery.js';
import { resolveOperativeRoot } from '../../core/operative-root.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'stat',
  summary: 'Inspect one repository-tracked file.',
  description: ['Prints the sdlc/stat/v1 report of the file as JSON: its repository path, tracked state, object kind and type, and file metadata.'],
  options: [
    { name: 'path', type: 'string', placeholder: 'file-path', description: 'Repository-relative path of a tracked file.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit JSON output; the report is always JSON.' },
  ],
  examples: [
    'sdlc stat --path README.md',
    'sdlc stat --path .docs/work-items/WI-0001/work-item.json --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The report was printed.' },
    { code: 1, description: 'The path is missing, not tracked, or given twice, or an option or argument is not recognized.' },
  ],
};

export default function createStatCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'stat',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.path)) throw new DiscoveryError('Duplicate --path option.');
      if (typeof argv.path !== 'string' || argv.path.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const report = await statTrackedPath(await resolveOperativeRoot(), argv.path);
      console.log(JSON.stringify(report, null, 2));
      return 0;
    },
  };
}
