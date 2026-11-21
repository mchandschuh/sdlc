import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { evaluateWorkItemCompleteness } from '../../../core/work-item-traceability.js';

export default function createWorkItemCompletenessCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item completeness',
    describe: 'Evaluate work-item completeness as JSON',
    builder: (argv) => argv.usage('Usage: sdlc work-item completeness --work-item <work-item> --json').option('work-item', { type: 'string', describe: 'Work-item ID' }).option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (typeof argv.workItem !== 'string' || argv.json !== true) throw new DiscoveryError('Usage: sdlc work-item completeness --work-item <work-item> --json');
      const context = await resolveCommandContext(); const report = await evaluateWorkItemCompleteness(context.repositoryRoot, context.schemaRegistryRoot, argv.workItem); console.log(JSON.stringify(report, null, 2)); return report.complete ? 0 : 1;
    },
  };
}