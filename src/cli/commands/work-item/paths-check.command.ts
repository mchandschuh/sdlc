import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { formatWorkItemPathsCheck, reportWorkItemPathsCheck } from '../../../core/work-item-paths-check.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item paths-check',
  summary: 'Report the paths a work item\'s context branch changes outside its tasks\' ownedPaths or inside a non-goal\'s forbiddenFileWrites.',
  description: [
    'Reads committed Git objects only and writes nothing: no ref, index, file or worktree changes. It lists `git diff --name-status <primary>...<context branch>` (the primary branch is master, otherwise main; the context branch is the context.branch.name of the work item\'s work-item.json on it), a rename as its old and its new path, and reports for each path the tasks that own it, the forbiddenFileWrites entries of the work item\'s non-goals that contain it, and the scope approval commit that granted it.',
    'A task owns a path when an ownedPaths entry of its record at the merge base of the two branches, or an entry that a commit of the context branch with the subject "<ID>: scope: extend ownedPaths of <taskUid>" added to its record, equals the path or contains it at a / boundary: the matching that STATE scope-check uses. A forbidden path is granted only when such an approval commit added exactly that path and its message names the path and every entry that holds it; the grant covers that path, not the rest of the entry. The work item\'s own work-item.json and the files under its steps directory are lifecycle files and give no finding.',
    'A path that no task owns, and a forbidden path without a grant, are findings, each named with the task, non-goal and entry involved. This is a report: nothing runs it as a gate.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-paths-check/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item paths-check --work-item WI-0001',
    'sdlc work-item paths-check --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'Every changed path is owned or a lifecycle file, and none is forbidden without a grant.' },
    {
      code: 1,
      description: 'A changed path is not owned or is forbidden without a grant, or the work item cannot be checked: --work-item is missing, malformed, or given twice, the work item has no work-item.json on the primary branch, or names no context branch, or its context branch does not exist, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemPathsCheckCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item paths-check',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError('Missing --work-item option. Run `sdlc work-item paths-check --help` for usage.');
      const workItemId = argv.workItem;
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
      const report = reportWorkItemPathsCheck((await resolveCommandContext()).repositoryRoot, workItemId);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatWorkItemPathsCheck(report).join('\n'));
      return report.valid ? 0 : 1;
    },
  };
}
