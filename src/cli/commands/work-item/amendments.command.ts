import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { formatWorkItemAmendments, reportWorkItemAmendments } from '../../../core/work-item-amendments.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item amendments',
  summary: 'Print the amendments of a work item\'s requirements and what is in force.',
  description: [
    'Reads every work-item.json of the checkout and writes nothing. For each requirement and acceptance criterion of the work item it reports the amendmentHistory the record keeps, each requirement of another work item whose amends names it (with that work item and its status, the kind, and the reason), each requirement or acceptance criterion of another work item whose amendmentHistory names it in conflictRefs, and whether it is in force. A requirement is in force until a requirement of a complete work item amends or supersedes it, or for an acceptance criterion its requirement; the code and tests then follow the amending requirement. It also lists the amends links the work item\'s own requirements declare, with the status of the work item each names.',
    'Run it for every work item whose requirements you read, because a complete work item\'s record is never edited and so never points to the requirements that amend it.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-amendments/v1 JSON response.' },
  ],
  examples: [
    'sdlc work-item amendments --work-item WI-0001',
    'sdlc work-item amendments --work-item WI-0001 --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The amendments of the work item were printed.' },
    {
      code: 1,
      description: '--work-item is missing, malformed, or given twice, the work item has no directory or only a work-item-request.md, its work-item.json cannot be read, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemAmendmentsCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item amendments',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const workItemId = argv.workItem;
      if (!/^[A-Z]{1,10}-[0-9]+$/u.test(workItemId)) throw new DiscoveryError(`Invalid work-item ID: ${workItemId}`);
      const report = await reportWorkItemAmendments((await resolveCommandContext()).repositoryRoot, workItemId);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatWorkItemAmendments(report).join('\n'));
      return 0;
    },
  };
}
