import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { selectNextDependencyTask } from '../../../core/dependency-graph.js';
import { resolveOperativeRoot } from '../../../core/operative-root.js';

function printNextTask(workItemId: string, selection: Awaited<ReturnType<typeof selectNextDependencyTask>>, json: boolean): void {
  const task = selection.task;
  const response = { schema: 'https://schemas.handschuh.dev/sdlc/cli-task-next/v1', workItemId, selection: task ? 'selected' : 'none', task: task ? { taskUid: task.taskUid, taskType: task.taskType, processingStatus: task.processingStatus, taskStatus: task.taskStatus, path: task.path, dependencies: task.dependsOn } : null, findings: selection.findings.map((item) => `[${item.code}] ${item.message}`) } as const;
  if (json) {
    console.log(JSON.stringify(response, null, 2));
    return;
  }
  if (task) {
    console.log(`Next task for ${workItemId}:`);
    console.log(`  ${task.taskUid}  ${task.taskType.padEnd(14)} ${task.processingStatus.padEnd(22)} ${task.path}`);
  } else console.log(`No task requires processing for ${workItemId}.`);
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'task next',
  summary: 'Select the first task that is not complete and whose explicit dependencies are complete.',
  description: ['Walks the dependency order of the task records of the work item; only task.status complete satisfies a dependency. Prints the selected task, or that no task requires processing.'],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-task-next/v1 JSON response.' },
  ],
  examples: [
    'sdlc task next --work-item WI-0001',
    'sdlc task next --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'A task was selected, or no task requires processing.' },
    {
      code: 1,
      description: 'The dependency graph has findings, --work-item is missing, malformed, given twice, or not found, or an option or argument is not recognized.',
    },
  ],
};

export default function createTaskNextCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task next',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(argv.workItem)) throw new DiscoveryError(`Invalid work-item ID: ${argv.workItem}`);
      const selection = await selectNextDependencyTask(await resolveOperativeRoot(), argv.workItem);
      printNextTask(argv.workItem, selection, argv.json === true);
      return selection.findings.length === 0 ? 0 : 1;
    },
  };
}