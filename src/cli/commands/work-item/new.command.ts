import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { createWorkItemNew, priorityValue } from '../../../core/work-item-new.js';
import { REQUEST_PRIORITIES } from '../../../core/work-item-request.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item new',
  summary: 'Create and commit a work-item request on master.',
  description: [
    'Allocates the next WI-#### identifier from the work-item directories on master, writes .docs/work-items/<id>/work-item-request.md as a front-matter document with the title and priority and the request as its body, and commits only that file to master.',
  ],
  options: [
    // Not global: `work-item new edit` is nested under this command and must not inherit the demanded title.
    { name: 'title', type: 'string', placeholder: 'title', description: 'Work-item title.', required: true, demandOption: true, global: false },
    { name: 'request', type: 'string', placeholder: 'request | file path', description: 'Request text, or the path of a file that contains it.' },
    // Not global either: the nested edit has no priority and must reject `--priority` as unknown.
    { name: 'priority', type: 'string', placeholder: 'priority', description: `Request priority, one of ${REQUEST_PRIORITIES.join(', ')}; medium when omitted.`, global: false },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-new/v1 JSON response.' },
  ],
  examples: [
    "sdlc work-item new --title 'Add a summary command'",
    "sdlc work-item new --title 'Add a summary command' --request request.md --json",
  ],
  exitStatuses: [
    { code: 0, description: 'The request was created and committed.' },
    {
      code: 1,
      description: '--title is missing or empty, --priority is not a known priority, an option was given twice, the request cannot be created or committed, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemNewCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item new',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.title)) throw new DiscoveryError('Duplicate --title option.');
      if (Array.isArray(argv.request)) throw new DiscoveryError('Duplicate --request option.');
      if (Array.isArray(argv.priority)) throw new DiscoveryError('Duplicate --priority option.');
      if (typeof argv.title !== 'string' || argv.title.trim().length === 0) throw new DiscoveryError(renderUsage(HELP));
      const priority = priorityValue(argv.priority === undefined ? undefined : String(argv.priority));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await createWorkItemNew(context.repositoryRoot, argv.title, typeof argv.request === 'string' ? argv.request : undefined, priority);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(`Created ${report.workItemId} in ${report.requestPath} (${report.commit}).`);
      return 0;
    },
  };
}