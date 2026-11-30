import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { createWorkItemNew, createWorkItemNewFromFile, dependsOnValues, priorityValue, type WorkItemNewReport } from '../../../core/work-item-new.js';
import { REQUEST_PRIORITIES } from '../../../core/work-item-request.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item new',
  summary: 'Create and commit a work-item request on master.',
  description: [
    'Allocates the next WI-#### identifier from the work-item directories on master, writes .docs/work-items/<id>/work-item-request.md as a front-matter document with the title, the priority, and the --depends-on work items as dependsOn when any are given, and the request as its body, and commits only that file to master.',
    'With --file, the file must be a complete front-matter request document that holds a title and a priority, and optionally a dependsOn; it is committed unchanged as the request, and its title names the commit. --file cannot be combined with --title, --request, --priority, or --depends-on.',
  ],
  options: [
    // Not global: `work-item new edit` is nested under this command and must not inherit the conditionally required title.
    { name: 'title', type: 'string', placeholder: 'title', description: 'Work-item title.', requiredWhen: '--file is not given', global: false },
    { name: 'request', type: 'string', placeholder: 'request | file path', description: 'Request text, or the path of a file that contains it.' },
    // Not global either: the nested edit has no priority and must reject `--priority` as unknown.
    { name: 'priority', type: 'string', placeholder: 'priority', description: `Request priority, one of ${REQUEST_PRIORITIES.join(', ')}; medium when omitted.`, global: false },
    // Not global either: the nested edit has no dependencies and must reject `--depends-on` as unknown.
    { name: 'depends-on', type: 'string', placeholder: 'work-item-id', repeatable: true, description: 'A work item the request depends on, written to the front-matter dependsOn in the given order; a bare work-item identifier such as WI-0001, each given once.', global: false },
    // Not global either: `--file` belongs to `work-item new` only.
    { name: 'file', type: 'string', placeholder: 'file-path', description: 'A front-matter work-item-request.md document to commit unchanged as the request.', global: false },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-new/v1 JSON response.' },
  ],
  examples: [
    "sdlc work-item new --title 'Add a summary command'",
    "sdlc work-item new --title 'Add a summary command' --request request.md --json",
    "sdlc work-item new --title 'Plan after its dependency' --depends-on WI-0001 --depends-on WI-0003",
    'sdlc work-item new --file work-item-request.md --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The request was created and committed.' },
    {
      code: 1,
      description: '--title is missing or empty without --file, --priority is not a known priority, a --depends-on value is not a work-item identifier or is given twice, a --depends-on value or an entry of the dependsOn of a --file document names a work item that has neither work-item-request.md nor work-item.json on master, --file is empty, is not a regular file, is not a front-matter request document, or is combined with --title, --request, --priority, or --depends-on, an option was given twice, the request cannot be created or committed, or an option or argument is not recognized.',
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
      if (Array.isArray(argv.file)) throw new DiscoveryError('Duplicate --file option.');
      const dependsOnOption = argv.dependsOn;
      const dependsOn = dependsOnOption === undefined ? [] : (Array.isArray(dependsOnOption) ? dependsOnOption : [dependsOnOption]).map(String);
      if (argv.file !== undefined) {
        // The file supplies the title, the priority, the dependencies, and the body; a second source for any of them is refused.
        const combined = (['title', 'request', 'priority', 'dependsOn'] as const).filter((name) => argv[name] !== undefined)
          .map((name) => (name === 'dependsOn' ? '--depends-on' : `--${name}`));
        if (combined.length > 0) throw new DiscoveryError(`--file cannot be combined with ${combined.join(', ')}.`);
        const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
        return print(await createWorkItemNewFromFile(context.repositoryRoot, String(argv.file)), argv.json === true);
      }
      if (argv.title === undefined) throw new DiscoveryError('Missing required argument: title');
      if (typeof argv.title !== 'string' || argv.title.trim().length === 0) throw new DiscoveryError(renderUsage(HELP));
      const priority = priorityValue(argv.priority === undefined ? undefined : String(argv.priority));
      const dependencies = dependsOnValues(dependsOn);
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await createWorkItemNew(context.repositoryRoot, argv.title, typeof argv.request === 'string' ? argv.request : undefined, priority, dependencies);
      return print(report, argv.json === true);
    },
  };
}

function print(report: WorkItemNewReport, json: boolean): number {
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(`Created ${report.workItemId} in ${report.requestPath} (${report.commit}).`);
  return 0;
}