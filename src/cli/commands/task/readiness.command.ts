import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { evaluateTaskReadiness } from '../../../core/task-readiness.js';

export default function createTaskReadinessCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task readiness',
    describe: 'Evaluate deterministic task processing readiness',
    builder: (argv) => argv
      .usage('Usage: sdlc task readiness --task <task> [--repository-root <path>] [--json]')
      .option('task', { type: 'string', describe: 'Task UID' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.task)) throw new DiscoveryError('Duplicate --task option.');
      if (typeof argv.task !== 'string' || !/^[A-Z]{1,10}-[0-9]+-[0-9]{8}$/u.test(argv.task)) throw new DiscoveryError('Usage: sdlc task readiness --task <task> [--repository-root <path>] [--json]');
      const workItemId = argv.task.slice(0, argv.task.lastIndexOf('-'));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await evaluateTaskReadiness(context.repositoryRoot, workItemId, argv.task, context.schemaRegistryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`Task readiness for ${report.taskUid}: ${report.decision}`);
        if (report.action) console.log(`  action: ${report.action}`);
        for (const finding of report.findings) console.error(`Finding [${finding.code}]: ${finding.message}`);
      }
      return report.decision === 'ready' ? 0 : 1;
    },
  };
}