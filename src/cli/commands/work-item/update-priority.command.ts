import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { REQUEST_PRIORITIES } from '../../../core/work-item-request.js';
import { updateWorkItemPriority } from '../../../core/work-item-update-priority.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item update-priority',
  summary: 'Set the priority of one work item on master and on its context branch together.',
  description: [
    'Replaces the front-matter priority of the work item\'s work-item-request.md and sets the priority of its work-item.json on master and, when master\'s work-item.json names a context branch that exists, on that branch too, with one commit per branch and the subject "<work-item>: chore(work-item): set priority to <priority>". A legacy "# <title>" request, which states no priority, is left unchanged. Both branches move together or not at all, every checkout that has one of them checked out is brought in line for the changed files only, and both are moved back when a checkout cannot be brought in line. Planning branches are never written. A work item that already has the priority gets no commit.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'Work item whose priority to set, such as WI-0001.', required: true, demandOption: true },
    { name: 'priority', type: 'string', placeholder: 'priority', description: `New priority, one of ${REQUEST_PRIORITIES.join(', ')}.`, required: true, demandOption: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-update-priority/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item update-priority --work-item WI-0001 --priority high',
    'sdlc work-item update-priority --work-item WI-0001 --priority low --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The priority was set and committed, or the work item already had it and nothing was committed.' },
    {
      code: 1,
      description: '--work-item or --priority is missing, given twice, or invalid, the work item has no request on master, its priority cannot be recorded (a request-only work item with a legacy request, or a work-item/v2 record), it is request-only and its planning branch exists, a checkout of a branch it would change has an uncommitted change to a file it would change, a branch moved while it ran, a checkout could not be brought in line, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemUpdatePriorityCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item update-priority',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.priority)) throw new DiscoveryError('Duplicate --priority option.');
      if (typeof argv.workItem !== 'string' || typeof argv.priority !== 'string') throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await updateWorkItemPriority(context.repositoryRoot, { workItemId: argv.workItem, priority: argv.priority });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) {
        const branches = report.branches.map((branch) => `${branch.branch} (${branch.commit})`).join(' and ');
        console.log(`Set the priority of ${report.workItemId} to ${report.priority} on ${branches}.`);
      } else console.log(`${report.workItemId} already has priority ${report.priority}; nothing was committed.`);
      return 0;
    },
  };
}
