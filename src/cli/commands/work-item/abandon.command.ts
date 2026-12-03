import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { abandonWorkItem } from '../../../core/work-item-abandon.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item abandon',
  summary: 'Abandon a work item that is not complete, withdrawn or abandoned: commit its abandoned status to the merge target, and remove its worktree and delete its context branch where they exist.',
  description: [
    'It abandons a planned work item and every other work item whose work-item.json on the merge target has a status other than complete, withdrawn or abandoned; those three, a request-only work item and a missing work item are refused. Run it from a checkout on the merge target, where the work-item.json must have no uncommitted change. A worktree that has the context branch checked out must have no modified tracked file and no untracked file that Git does not ignore; ignored files are removed with the worktree.',
    'It commits status: abandoned to the merge target with the subject "<work-item>: chore(work-item): abandon work item" and a body naming the context branch and its tip commit, then removes that worktree and deletes the context branch, each only when it exists. It never switches the checkout it runs in. A work item that was never started, or whose branch and worktree no longer exist, is abandoned by the commit alone. If a step after the abandon commit fails, the commit stays and the error names it and what is left in place.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-work-item-abandon/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item abandon --work-item WI-0001',
    'sdlc work-item abandon --work-item WI-0001 --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The work item was abandoned, and its worktree and context branch, where they existed, were removed.' },
    {
      code: 1,
      description: '--work-item is missing, given twice, or not found, the work item is complete, withdrawn, abandoned or request-only, the checkout, record, worktree, or validation precondition failed, the merge target moved, the abandon commit or a later step failed, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemAbandonCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item abandon',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await abandonWorkItem(context.repositoryRoot, argv.workItem);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(report.message);
      return 0;
    },
  };
}
