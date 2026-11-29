import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { buildWorkItemTrace, formatWorkItemTrace } from '../../../core/work-item-trace.js';

const USAGE = 'Usage: sdlc work-item trace --work-item <work-item> [--repository-root <path>] [--json]';
const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

export default function createWorkItemTraceCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item trace',
    describe: 'Trace acceptance criteria to test cases, implementations, committed markers, and executions',
    builder: (argv) => argv
      .usage(USAGE)
      .option('work-item', { type: 'string', describe: 'Work-item ID' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError(`Duplicate --work-item option. ${USAGE}`);
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(USAGE);
      if (!WORK_ITEM_ID.test(argv.workItem)) throw new DiscoveryError(`Invalid work-item ID: ${argv.workItem}`);
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await buildWorkItemTrace(context.repositoryRoot, argv.workItem, context.schemaRegistryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatWorkItemTrace(report)) console.log(line);
      return report.valid ? 0 : 1;
    },
  };
}
