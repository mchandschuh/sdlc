import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { withdrawWorkItem } from '../../../core/work-item-withdraw.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item withdraw',
  summary: 'Withdraw a request-only or planned work item that will not be done, with one commit on master.',
  description: [
    'Reads the work item from master only. A request-only work item gets `status: withdrawn` in the front matter of its work-item-request.md (a legacy "# Title" request is converted to front matter); a planned work item whose context branch does not exist gets the status withdrawn in its work-item.json. The commit changes only that record; its subject is `<id>: withdraw: <title>` and --reason is its body. A work item that is already withdrawn succeeds without a commit.',
    'The command refuses, changing nothing, while the planning branch <id>-planning exists, for a started work item (active, or its context branch exists), and for a complete work item or any other status.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'Work item to withdraw, such as WI-0001.', required: true, demandOption: true },
    { name: 'reason', type: 'string', placeholder: 'text', description: 'Why the work item will not be done; it becomes the commit body.' },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-withdraw/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item withdraw --work-item WI-0001',
    "sdlc work-item withdraw --work-item WI-0001 --reason 'Superseded by WI-0002' --json",
  ],
  exitStatuses: [
    { code: 0, description: 'The work item was withdrawn and committed, or it was already withdrawn and nothing was committed.' },
    {
      code: 1,
      description: '--work-item is missing or malformed, --reason is empty, an option was given twice, the work item has no record on master, its planning branch exists, it is started, complete, or has another status, its record is not valid, the withdrawal cannot be committed, or an option or argument is not recognized.',
    },
  ],
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export default function createWorkItemWithdrawCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item withdraw',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.reason)) throw new DiscoveryError('Duplicate --reason option.');
      if (typeof argv.workItem !== 'string') throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(optionalString(argv.repositoryRoot));
      const report = await withdrawWorkItem(context.repositoryRoot, {
        workItemId: argv.workItem,
        reason: optionalString(argv.reason),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) console.log(`Withdrew ${report.workItemId} on master in ${report.path} (${report.commit}).`);
      else console.log(`${report.workItemId} is already withdrawn on master; nothing was committed.`);
      return 0;
    },
  };
}
