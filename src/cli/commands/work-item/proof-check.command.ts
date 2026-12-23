import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { buildProofCheck, formatProofCheck } from '../../../core/work-item-proof-check.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item proof-check',
  summary: 'Report which recorded tests of a work item fail without its production change, and which tests the branch removed.',
  description: [
    'Reads the work item\'s context branch and the primary branch from Git and runs each recorded test of an executable test case, selected by the path and selector of its testImplementations entry, in a temporary detached worktree at the branch tip in which every path the branch changed (other than a recorded test path and the work item\'s own records) has its merge-base content. It runs only the recorded tests, each with a time limit of 120 seconds, and never changes the checkout it runs in; the temporary worktree is removed on every path out.',
    'Each test case is reported as fails (the expected result), passes-without-change, or not-run with its reason (the path or the selector does not exist, the run timed out, or the dependencies are not installed). It also reports the tests that the merge base declares in the test files the branch changes and the tip lacks (removed-tests), the test cases whose recorded file declares fewer tests at the tip, and the commands it ran with their exit codes. Commit the tests and their testImplementations entries first: the entries are read from the implementation record on the branch.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-work-item-proof-check/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item proof-check --work-item WI-0001',
    'sdlc work-item proof-check --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The report was produced, whatever it found: passes-without-change and not-run results and removed tests included.' },
    {
      code: 1,
      description: 'The command could not run: --work-item is missing, malformed, or given twice, the work item does not exist, its context branch does not exist, or the temporary worktree could not be made, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemProofCheckCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item proof-check',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError(`Duplicate --work-item option. ${renderUsage(HELP)}`);
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (!WORK_ITEM_ID.test(argv.workItem)) throw new DiscoveryError(`Invalid work-item ID: ${argv.workItem}`);
      const context = await resolveCommandContext();
      const report = await buildProofCheck(context.repositoryRoot, argv.workItem);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatProofCheck(report)) console.log(line);
      return 0;
    },
  };
}
