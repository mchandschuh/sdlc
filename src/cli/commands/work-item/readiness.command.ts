import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { evaluateWorkItemReadiness } from '../../../core/work-item-readiness.js';

export default function createWorkItemReadinessCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item readiness',
    describe: 'Evaluate deterministic work-item processing readiness',
    builder: (argv) => argv
      .usage('Usage: sdlc work-item readiness --work-item <work-item> [--repository-root <path>] [--json]')
      .option('work-item', { type: 'string', describe: 'Work-item ID' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError('Usage: sdlc work-item readiness --work-item <work-item> [--repository-root <path>] [--json]');
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await evaluateWorkItemReadiness(context.repositoryRoot, argv.workItem, context.schemaRegistryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`Work-item readiness for ${report.workItemId}: ${report.decision}`);
        if (report.action) console.log(`  action: ${report.action}`);
        for (const finding of report.findings) console.error(`Finding [${finding.code}]: ${finding.message}`);
      }
      return report.decision === 'ready' ? 0 : 1;
    },
  };
}