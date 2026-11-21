import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { readTaskLifecycleStatus } from '../../../core/task-record.js';

export default function createTaskLifecycleStatusCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task lifecycle status',
    describe: 'Read the generic task lifecycle status',
    builder: (argv) => argv
      .usage('Usage: sdlc task lifecycle status --task <task> [--repository-root <path>] [--json]')
      .option('task', { type: 'string', describe: 'Task UID' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.task)) throw new DiscoveryError('Duplicate --task option.');
      if (typeof argv.task !== 'string' || !/^[A-Z]{1,10}-[0-9]+-[0-9]{8}$/u.test(argv.task)) throw new DiscoveryError('Usage: sdlc task lifecycle status --task <task> [--repository-root <path>] [--json]');
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await readTaskLifecycleStatus(context.repositoryRoot, context.schemaRegistryRoot, argv.task);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2)); else console.log(`${report.taskUid}: ${report.taskStatus}`);
      return 0;
    },
  };
}