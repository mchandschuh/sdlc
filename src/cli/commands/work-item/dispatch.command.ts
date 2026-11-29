import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { classifyWorkItems, formatDispatchReport } from '../../../core/work-item-dispatch.js';

export default function createWorkItemDispatchCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item dispatch',
    describe: 'Classify every open work item into the stage that needs an agent next',
    builder: (argv) => argv
      .usage('Usage: sdlc work-item dispatch [--json]')
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      const report = await classifyWorkItems((await resolveCommandContext()).repositoryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatDispatchReport(report).join('\n'));
      return 0;
    },
  };
}
