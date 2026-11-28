import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { formatWorkItemSummary, summarizeWorkItem } from '../../../core/work-item-summary.js';

const USAGE = 'Usage: sdlc work-item summary --work-item <work-item> [--json]';

export default function createWorkItemSummaryCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item summary',
    describe: 'Print a work item title and request',
    builder: (argv) => argv
      .usage(USAGE)
      .option('work-item', { type: 'string', describe: 'Work-item ID' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(USAGE);
      const workItemId = argv.workItem;
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
      const report = await summarizeWorkItem((await resolveCommandContext()).repositoryRoot, workItemId);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatWorkItemSummary(report).join('\n'));
      return 0;
    },
  };
}
