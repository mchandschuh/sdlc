import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { editWorkItemRequest } from '../../../core/work-item-new-edit.js';

const USAGE = 'Usage: sdlc work-item new edit --work-item <id> [--title <title>] [--request <request | file path>] [--repository-root <path>] [--json]';

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export default function createWorkItemNewEditCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item new edit',
    describe: 'Edit the title or request of a request-only work item on master',
    builder: (argv) => argv
      .usage(USAGE)
      .option('work-item', { type: 'string', demandOption: true, describe: 'Request-only work item to edit, such as WI-0001' })
      .option('title', { type: 'string', describe: 'New work-item title' })
      .option('request', { type: 'string', describe: 'New request content or a file path containing it' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.title)) throw new DiscoveryError('Duplicate --title option.');
      if (Array.isArray(argv.request)) throw new DiscoveryError('Duplicate --request option.');
      if (typeof argv.workItem !== 'string') throw new DiscoveryError(USAGE);
      const context = await resolveCommandContext(optionalString(argv.repositoryRoot));
      const report = await editWorkItemRequest(context.repositoryRoot, {
        workItemId: argv.workItem,
        title: optionalString(argv.title),
        request: optionalString(argv.request),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) console.log(`Edited the ${report.workItemId} request on master in ${report.requestPath} (${report.commit}).`);
      else console.log(`The ${report.workItemId} request on master already has this content; nothing was committed.`);
      return 0;
    },
  };
}
