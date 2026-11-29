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
  summary: 'Select the ready work item with the highest priority: a non-complete work item whose dependsOn work items are all complete.',
  description: [
    'Non-complete work items are considered by priority, highest first (urgent, high, medium, low, nit), and in work-item ID order within one priority. The priority is the priority of work-item.json, or the front-matter priority of a request-only work-item-request.md; a work item that states none is medium. A non-complete work item is skipped while any work item in its own dependsOn is not complete; a dependency that is missing, request-only, unreadable, the item itself, or part of a cycle blocks it. Every skipped work item is reported with its blocking dependencies and their statuses: one line each in human output, and in the skipped array of the JSON response. Blockers are not findings and do not change the exit status.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-next/v2 JSON response.' },
  ],
  examples: [
    'sdlc work-item next',
    'sdlc work-item next --json',
  ],
  exitStatuses: [
    { code: 0, description: 'A work item was selected, every work item is complete, or every remaining work item is waiting on dependencies.' },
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
