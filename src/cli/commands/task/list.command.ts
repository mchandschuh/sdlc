import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { discoverTasks } from '../../../core/discovery.js';
import { resolveOperativeRoot } from '../../../core/operative-root.js';

function printTasks(workItemId: string, report: Awaited<ReturnType<typeof discoverTasks>>, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ schema: 'sdlc-task-list/v1', workItemId, ...report }, null, 2));
    return;
  }
  console.log(`Tasks for ${workItemId}:`);
  for (const task of report.items) console.log(`  ${task.taskUid}  ${task.taskType.padEnd(14)} ${task.processingStatus.padEnd(22)} ${task.path}`);
  if (report.items.length === 0) console.log('  none');
  for (const finding of report.findings) console.error(`Finding: ${finding}`);
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'task list',
  summary: 'List the task records of a work item.',
  description: ['Discovers the task envelopes under the stepsPath of the work item and prints each task identifier, type, processing status, and path; an unreadable record is a finding.'],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-task-list/v1 JSON report.' },
  ],
  examples: [
    'sdlc task list --work-item WI-0001',
    'sdlc task list --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'Every task record was read without findings.' },
    { code: 1, description: 'A record has findings, --work-item is missing, given twice, or not found, or an option or argument is not recognized.' },
  ],
};

export default function createTaskListCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task list',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const report = await discoverTasks(await resolveOperativeRoot(), argv.workItem);
      printTasks(argv.workItem, report, argv.json === true);
      return report.findings.length > 0 ? 1 : 0;
    },
  };
}