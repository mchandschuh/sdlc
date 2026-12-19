import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { buildWorkItemEvidenceCheck, formatWorkItemEvidenceCheck } from '../../../core/work-item-evidence-check.js';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item evidence-check',
  summary: 'Report whether the recorded evidence of a work item is complete and current at the branch tip.',
  description: [
    'Reads the work item\'s records on the branch the command runs on (HEAD) and the Git history of that branch with read-only commands, and writes nothing. It reports each finding with its code, the repository-relative path and a remediation: open-finding-on-accepted-review (the latest review result, the result of the review task that has a result and the highest orderKey, has the decision accepted and a finding with status open), criterion-not-evaluated (an acceptance criterion of work-item.json that the latest review result does not name, as a whole identifier, in an evaluation summary or in a review criterion an evaluation references), evidence-stale (an implementation or review record with a result is older than a later commit that changes a path outside .docs/work-items/<id>/), and trace-gap (the gap count of sdlc work-item trace, which is not recomputed).',
    'The command only reports: it decides no lifecycle transition and is no gate, so its exit status is no condition for finishing a task or accepting a review.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true, demandOption: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-evidence-check/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item evidence-check --work-item WI-0001',
    'sdlc work-item evidence-check --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The recorded evidence of the work item has no finding.' },
    {
      code: 1,
      description: 'The check reports a finding, --work-item is missing, malformed, or given twice, the work item has no directory or only a work-item-request.md, its work-item.json or a task record cannot be read, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemEvidenceCheckCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item evidence-check',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (!WORK_ITEM_ID.test(argv.workItem)) throw new DiscoveryError(`Invalid work-item ID: ${argv.workItem}`);
      const context = await resolveCommandContext();
      const report = await buildWorkItemEvidenceCheck(context.repositoryRoot, argv.workItem, context.schemaRegistryRoot);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatWorkItemEvidenceCheck(report)) console.log(line);
      return report.findings.length === 0 ? 0 : 1;
    },
  };
}
