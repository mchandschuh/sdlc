import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { startWorkItem } from '../../../core/work-item-start.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item start',
  summary: 'Create and switch to the declared context branch of a work item and record that it was created.',
  description: [
    'Run it from the merge target with a clean worktree. It creates context.branch.name, switches to it, writes context.branch.created: true, and commits that change. It does not change the work-item status. Repeating it on the created context branch changes nothing.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-work-item-start/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item start --work-item WI-0001',
    'sdlc work-item start --work-item WI-0001 --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The context branch was started, or was already started and selected.' },
    {
      code: 1,
      description: '--work-item is missing, given twice, or not found, a branch or worktree precondition failed, or an option or argument is not recognized.',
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