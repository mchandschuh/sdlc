import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { registeredRepositories } from '../../../core/repository-registry.js';
import { formatWorkItemSummary, otherRepositoryDependencies, summarizeWorkItem, workItemDependsOn } from '../../../core/work-item-summary.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item summary',
  summary: 'Print a work item title, status, objective, task table, and request.',
  description: [
    'Reads work-item.json when it exists and otherwise the request-only work-item-request.md, and writes nothing. It prints "<work-item>: <title>", "Status: <status>" (withdrawn for a request-only work item whose front matter has status: withdrawn, written for any other request-only work item), and "Objective: <objective>" from work-item.json, then a blank line and a table of the task records under the work item\'s stepsPath with each task\'s type, status, and title in task list order, or "Tasks: none", then a blank line and the request, wrapped to 120 characters per line; an empty request prints no request. For a work item that declares a work item of another repository, a header line "Depends on:" lists all its dependencies in declaration order, one of another repository as <repository>/<WI>, and the JSON response holds the declared entries in dependsOn.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-summary/v2 JSON response, with the status, objective, tasks, and the request unwrapped.' },
  ],
  examples: [
    'sdlc work-item summary --work-item WI-0001',
    'sdlc work-item summary --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The title, status, objective, task table, and request were printed.' },
    {
      code: 1,
      description: '--work-item is missing, malformed, or given twice, the work item is not found, its work-item.json or work-item-request.md cannot be read or is invalid, the work-item.json has no status, objective, or stepsPath, a task record under its stepsPath cannot be read or lacks a type, title, or status, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemSummaryCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item summary',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const workItemId = argv.workItem;
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
      const context = await resolveCommandContext();
      const summary = await summarizeWorkItem(context.repositoryRoot, workItemId);
      const dependencies = await otherRepositoryDependencies(
        context.repositoryRoot,
        await workItemDependsOn(context.repositoryRoot, summary.path),
        () => registeredRepositories(context.config?.repositories),
      );
      const report = dependencies === undefined ? summary : { ...summary, dependsOn: dependencies.entries };
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatWorkItemSummary(report, dependencies?.line).join('\n'));
      return 0;
    },
  };
}
