import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { startWorkItem } from '../../../core/work-item-start.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item start',
  summary: 'Start a planned work item: commit its active status to the merge target, create its context branch, and add a worktree for it.',
  description: [
    'Run it from a checkout on the merge target, where the work item must be planned and its work-item.json must have no uncommitted change. It commits status: active and context.branch.created: true to the merge target with the subject "<work-item>: chore(work-item): start processing branch", creates context.branch.name at that commit, and adds a linked worktree for the branch at <parent of the checkout>/<checkout directory name>-<branch>. It never switches the checkout it runs in, and if a step after the start commit fails, it rolls back what it created where it can and names anything it could not undo.',
    'Repeating it on an active work item whose branch and worktree exist changes nothing and reports started: false.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-work-item-start/v2 JSON response.' },
  ],
  examples: [
    'sdlc work-item start --work-item WI-0001',
    'sdlc work-item start --work-item WI-0001 --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The work item was started, or was already started with its branch and worktree in place.' },
    {
      code: 1,
      description: '--work-item is missing, given twice, or not found, the work item is not planned or is active without its branch or worktree, the checkout, branch, worktree, or validation precondition failed, the start commit or a later step failed, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemStartCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item start',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await startWorkItem(context.repositoryRoot, argv.workItem);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(report.message);
      return 0;
    },
  };
}