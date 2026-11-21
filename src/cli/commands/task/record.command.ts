import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { recordTask } from '../../../core/task-record.js';

export default function createTaskRecordCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task record',
    describe: 'Record a structured task result with an optional lifecycle status',
    builder: (argv) => argv
      .usage('Usage: sdlc task record --task <task> --result <path-or-inline-json-or-yaml> [--status <status>] [--repository-root <path>] [--json]')
      .option('task', { type: 'string', describe: 'Task UID' })
      .option('result', { type: 'string', describe: 'Result file path or inline JSON/YAML object' })
      .option('status', { type: 'string', describe: 'Optional task lifecycle status' })
      .option('repository-root', { type: 'string', describe: 'Use an explicit repository root' })
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      if (Array.isArray(argv.task) || Array.isArray(argv.result) || Array.isArray(argv.status)) throw new DiscoveryError('Duplicate task record option.');
      if (typeof argv.task !== 'string' || !/^[A-Z]{1,10}-[0-9]+-[0-9]{8}$/u.test(argv.task) || typeof argv.result !== 'string') throw new DiscoveryError('Usage: sdlc task record --task <task> --result <path-or-inline-json-or-yaml> [--status <status>] [--repository-root <path>] [--json]');
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await recordTask(context.repositoryRoot, context.schemaRegistryRoot, argv.task, argv.result, typeof argv.status === 'string' ? argv.status : undefined);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2)); else console.log(`Recorded result for ${report.taskUid}.`);
      return 0;
    },
  };
}