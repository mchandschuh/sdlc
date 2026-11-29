import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { editWorkItemRequest } from '../../../core/work-item-new-edit.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item new edit',
  summary: 'Edit the title or request of a request-only work item on master.',
  description: [
    'Reads the work-item-request.md of a work item that has no work-item.json on master, in either request document format, replaces its title, its body, or both, and commits only that file to master. The priority and the front matter are kept. An edit that changes nothing succeeds without a commit.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'Request-only work item to edit, such as WI-0001.', required: true, demandOption: true },
    { name: 'title', type: 'string', placeholder: 'title', description: 'New work-item title.', requiredWhen: '--request is not given' },
    { name: 'request', type: 'string', placeholder: 'request | file path', description: 'New request text, or the path of a file that contains it.', requiredWhen: '--title is not given' },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-new-edit/v1 JSON response.' },
  ],
  examples: [
    "sdlc work-item new edit --work-item WI-0001 --title 'Add a summary command'",
    'sdlc work-item new edit --work-item WI-0001 --request request.md --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The request was edited and committed, or it already had this content and nothing was committed.' },
    {
      code: 1,
      description: '--work-item is missing or malformed, neither --title nor --request is given, --title is empty, an option was given twice, the work item has no request or is qualified on master, the request or the edit result is not a valid request document, the edit cannot be committed, or an option or argument is not recognized.',
    },
  ],
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export default function createWorkItemNewEditCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item new edit',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (Array.isArray(argv.title)) throw new DiscoveryError('Duplicate --title option.');
      if (Array.isArray(argv.request)) throw new DiscoveryError('Duplicate --request option.');
      if (typeof argv.workItem !== 'string') throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(optionalString(argv.repositoryRoot));
      const report = await editWorkItemRequest(context.repositoryRoot, {
        workItemId: argv.workItem,
        title: optionalString(argv.title),
        request: optionalString(argv.request),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) console.log(`Edited the ${report.workItemId} request on master in ${report.requestPath} (${report.commit}).`);
      else console.log(`The ${report.workItemId} request on master already has this content; nothing was committed.`);
      return 0;
    },
  };
}
