import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { formatWorkItemSummary, summarizeWorkItem } from '../../../core/work-item-summary.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item summary',
  summary: 'Print the title and request of one work item.',
  description: [
    'Reads work-item.json when it exists and otherwise the request-only work-item-request.md, and writes nothing. It prints "<work-item>: <title>", then a blank line and the request, wrapped to 120 characters per line; an empty request prints only the title line.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-summary/v1 JSON response, with the request unwrapped.' },
  ],
  examples: [
    'sdlc work-item summary --work-item WI-0001',
    'sdlc work-item summary --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The title and request were printed.' },
    {
      code: 1,
      description: '--work-item is missing, malformed, or given twice, the work item is not found, its work-item.json or work-item-request.md cannot be read or is invalid, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemSummaryCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item summary',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const workItemId = argv.workItem;
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
      const report = await summarizeWorkItem((await resolveCommandContext()).repositoryRoot, workItemId);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatWorkItemSummary(report).join('\n'));
      return 0;
    },
  };
}
