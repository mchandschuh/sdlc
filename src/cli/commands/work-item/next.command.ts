import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { nextWorkItem, type SkippedWorkItem, type WorkItemBlocker } from '../../../core/work-item-next.js';
import { registeredRepositories } from '../../../core/repository-registry.js';

/** A blocker as declared, followed by its status, or by why it has none. */
function blockerText(blocker: WorkItemBlocker): string {
  const state = blocker.status ?? (blocker.reason === 'unavailable' ? 'repository unavailable' : blocker.reason);
  return `${blocker.dependency} (${state})`;
}

function skippedLine(item: SkippedWorkItem): string {
  const blockers = item.blockedBy.map(blockerText).join(', ');
  return `Skipped ${item.workItemId}  ${item.status}: waiting on ${blockers}`;
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item next',
  summary: 'Select, among the non-complete work items whose dependsOn work items are all complete, the one with the highest priority, discovery order breaking ties.',
  description: [
    'Non-complete work items are considered by priority, highest first (urgent, high, medium, low, nit), and in discovery order within one priority. The priority is the priority of work-item.json, or the front-matter priority of a request-only work-item-request.md; a work item that states none is medium. A non-complete work item is skipped while any work item in its own dependsOn is not complete; a dependency that is missing, request-only, unreadable, the item itself, or part of a cycle blocks it. Every skipped work item is reported with its blocking dependencies and their statuses: one line each in human output, and in the skipped array of the JSON response. Blockers are not findings and do not change the exit status. In human output, every finding of the report is printed on stderr, one line each, as Finding: <text>; the JSON response lists them in the findings array.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-next/v3 JSON response.' },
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
      const context = await resolveCommandContext();
      // The repository registry (the configuration's map while the registry file does not exist) lets next read dependencies on other repositories' work items.
      const report = await nextWorkItem(context.repositoryRoot, { repositories: await registeredRepositories(context.config?.repositories) });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        for (const item of report.skipped) console.log(skippedLine(item));
        const { workItem } = report;
        if (workItem) console.log(`Next work item: ${workItem.workItemId}  ${workItem.status}  ${workItem.title}`);
        else if (report.skipped.length > 0) console.log('No work item is ready: every remaining work item is waiting on dependencies.');
        else if (report.findings.length > 0) console.log('No work item could be selected because of the findings.');
        else console.log('No incomplete work item found.');
        // The findings behind the error exit, one stderr line each, in the order of the report.
        for (const finding of report.findings) console.error(`Finding: ${finding}`);
      }
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
