import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { nextWorkItem, type SkippedWorkItem } from '../../../core/work-item-next.js';

function skippedLine(item: SkippedWorkItem): string {
  const blockers = item.blockedBy.map((dependency) => `${dependency.workItemId} (${dependency.status ?? 'missing'})`).join(', ');
  return `Skipped ${item.workItemId}  ${item.status}: waiting on ${blockers}`;
}

export default function createWorkItemNextCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item next',
    describe: 'Select the first non-complete work item whose dependsOn work items are all complete',
    builder: (argv) => argv
      .usage('Usage: sdlc work-item next [--json]')
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      const report = await nextWorkItem((await resolveCommandContext()).repositoryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        for (const item of report.skipped) console.log(skippedLine(item));
        const { workItem } = report;
        if (workItem) console.log(`Next work item: ${workItem.workItemId}  ${workItem.status}  ${workItem.title}`);
        else if (report.skipped.length > 0) console.log('No work item is ready: every remaining work item is waiting on dependencies.');
        else console.log('No incomplete work item found.');
      }
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
