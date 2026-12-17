import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { formatWorkItemPlanCurrency, reportWorkItemPlanCurrency } from '../../../core/work-item-plan-currency.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item plan-currency',
  summary: 'Report what landed on the primary branch since a work item\'s plan that the plan or its tests depend on.',
  description: [
    'Reads only committed trees and Git history of the repository, never the working tree or the index, and changes nothing. The baseline is the commit of the first-parent history of the primary branch (master, otherwise main) that first holds the work item\'s work-item.json; each later first-parent commit of the primary branch is a landing, compared with its first parent. The task records and the test strategy are read at the tip of the work item\'s context branch when that branch exists, otherwise at the primary tip.',
    'It reports three kinds of finding. touched-path: a landing changed a path inside an ownedPaths entry of a task, a path named in a task\'s references.required, or a test file recorded in a testImplementations entry or named in the target of a test case of the test strategy; it names the commit, its subject and the path. overlapping-work-item: a work item that became complete since the baseline owns paths that overlap this work item\'s; it names the work item, its title and the overlapping paths. plan-record-changed: a landing changed the work item\'s own work-item.json, work-item-request.md or a task record, except the start-processing-branch commit.',
    'A finding is a place to look, not a defect: the command judges nothing about whether a landing conflicts with the plan, and it rebases, blocks and flags nothing. Findings are printed on stdout in both modes.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-plan-currency/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item plan-currency --work-item WI-0001',
    'sdlc work-item plan-currency --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'No landing since the baseline touches the plan: the report has no finding.' },
    { code: 1, description: 'The report has at least one finding, --work-item is missing, malformed, or given twice, the work item has no work-item.json on the primary branch, the repository has neither a master nor a main branch, or an option or argument is not recognized.' },
  ],
};

export default function createWorkItemPlanCurrencyCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item plan-currency',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const workItemId = argv.workItem;
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
      const report = await reportWorkItemPlanCurrency((await resolveCommandContext()).repositoryRoot, workItemId);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatWorkItemPlanCurrency(report).join('\n'));
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
