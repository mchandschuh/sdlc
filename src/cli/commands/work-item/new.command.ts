import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { createWorkItemNew, priorityValue } from '../../../core/work-item-new.js';
import { REQUEST_PRIORITIES } from '../../../core/work-item-request.js';

const USAGE = 'Usage: sdlc work-item new --title <title> [--request <request | file path>] [--priority <priority>] [--repository-root <path>] [--json]';

export default function createWorkItemNewCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item new',
    describe: 'Create a work-item request on master',
    builder: (argv) => argv
      .usage(USAGE)
      // Not global: `work-item new edit` is nested under this command and must not inherit the demanded title.
      .option('title', { type: 'string', demandOption: true, global: false, describe: 'Work-item title' })
      .option('request', { type: 'string', describe: 'Request content or a file path containing the request' })
      // Not global either: the nested edit has no priority and must reject `--priority` as unknown.
      .option('priority', { type: 'string', global: false, describe: `Request priority: ${REQUEST_PRIORITIES.join(', ')} (default medium)` })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.title)) throw new DiscoveryError('Duplicate --title option.');
      if (Array.isArray(argv.request)) throw new DiscoveryError('Duplicate --request option.');
      if (Array.isArray(argv.priority)) throw new DiscoveryError('Duplicate --priority option.');
      if (typeof argv.title !== 'string' || argv.title.trim().length === 0) {
        throw new DiscoveryError(USAGE);
      }
      const priority = priorityValue(argv.priority === undefined ? undefined : String(argv.priority));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await createWorkItemNew(context.repositoryRoot, argv.title, typeof argv.request === 'string' ? argv.request : undefined, priority);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(`Created ${report.workItemId} in ${report.requestPath} (${report.commit}).`);
      return 0;
    },
  };
}