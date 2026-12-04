import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { reconsiderWorkItemDecision } from '../../../core/work-item-decision.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item reconsider',
  summary: 'Remove the acceptance decision of a request, with one commit on master, so it is checked again.',
  description: [
    'Reads the request from master only and removes its `acceptance` mapping with one commit on master that changes only work-item-request.md; every other byte of the request is kept, so the request is written again. The commit subject is `<id>: request(reconsider): <title>`, and --reason is its body when given. The command decides nothing and reconsiders nothing by itself: it only withdraws the earlier decision.',
    'A request that records no decision, a legacy "# Title" request included, is left as it is: the command reports changed false and commits nothing. The command refuses, changing nothing, a work item without a request on master, one with work-item.json there, a withdrawn request, and one whose planning branch <id>-planning exists.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'Work item whose decision is removed, such as WI-0001.', required: true, demandOption: true },
    { name: 'reason', type: 'string', placeholder: 'text', description: 'Why the decision is reconsidered; it becomes the commit body.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-reconsider/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item reconsider --work-item WI-0001',
    "sdlc work-item reconsider --work-item WI-0001 --reason 'The guidelines changed.' --json",
  ],
  exitStatuses: [
    { code: 0, description: 'The decision was removed and committed, or the request recorded no decision and nothing was committed.' },
    {
      code: 1,
      description: '--work-item is missing or malformed, --reason is empty, --work-item or --reason was given twice, the work item has no request on master, has work-item.json there, is withdrawn, or has a planning branch, the request is not valid, the change cannot be committed, or an option or argument is not recognized.',
    },
  ],
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export default function createWorkItemReconsiderCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item reconsider',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.reason)) throw new DiscoveryError('Duplicate --reason option.');
      if (typeof argv.workItem !== 'string') throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(undefined);
      const report = await reconsiderWorkItemDecision(context.repositoryRoot, {
        workItemId: argv.workItem,
        reason: optionalString(argv.reason),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) console.log(`Reconsidered ${report.workItemId} on master in ${report.path} (${report.commit}).`);
      else console.log(`${report.workItemId} records no decision on master; nothing was committed.`);
      return 0;
    },
  };
}
