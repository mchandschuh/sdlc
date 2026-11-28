import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { nextWorkItem, type SkippedWorkItem } from '../../../core/work-item-next.js';

function skippedLine(item: SkippedWorkItem): string {
  const blockers = item.blockedBy.map((dependency) => `${dependency.workItemId} (${dependency.status ?? 'missing'})`).join(', ');
  return `Skipped ${item.workItemId}  ${item.status}: waiting on ${blockers}`;
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item next',
  summary: 'Select the first discovered work item whose status is not complete.',
  description: ['Work items are considered in work-item ID order; work-item dependsOn is not consulted.'],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-next/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item next',
    'sdlc work-item next --json',
  ],
  exitStatuses: [
    { code: 0, description: 'A work item was selected, or every work item is complete.' },
    { code: 1, description: 'Work-item discovery reported findings, or an option or argument is not recognized.' },
  ],
};

export default function createWorkItemNextCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item next',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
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
