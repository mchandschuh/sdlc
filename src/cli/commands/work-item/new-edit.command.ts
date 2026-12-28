import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { editWorkItemRequest } from '../../../core/work-item-new-edit.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item new edit',
  summary: 'Edit the title, request, or dependencies of a request-only work item on master.',
  description: [
    'Reads the work-item-request.md of a work item that has no work-item.json on master, in either request document format, replaces its title, its body, or both, and adds work items to or removes them from the front-matter dependsOn, and commits only that file to master. The priority and the other front-matter keys are kept. At least one of --title, --request, --add-dependency, and --remove-dependency is required. --add-dependency and --remove-dependency need a front-matter request, not a legacy "# Title" one; added work items must have a request or a work-item.json on the primary branch of their repository, as --depends-on of work-item new requires. Both options take a bare work-item identifier, a global work-item reference, or <name>/<WI> of a registered repository, and compare work items by repository and identifier, not by spelling. An edit that changes nothing succeeds without a commit.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'id', description: 'Request-only work item to edit, such as WI-0001.', required: true, demandOption: true },
    { name: 'title', type: 'string', placeholder: 'title', description: 'New work-item title.', requiredWhen: 'no other edit option is given' },
    { name: 'request', type: 'string', placeholder: 'request | file path', description: 'New request text, or the path of a file that contains it.', requiredWhen: 'no other edit option is given' },
    { name: 'add-dependency', type: 'string', placeholder: 'work-item-id', repeatable: true, description: 'A work item to add to the front-matter dependsOn, after the declared ones, in the given order; a bare work-item identifier such as WI-0001, a global work-item reference, or <name>/<WI>, that has a request or a work-item.json on the primary branch of its repository, each work item given once. A declared one stays where it is.', requiredWhen: 'no other edit option is given', global: false },
    { name: 'remove-dependency', type: 'string', placeholder: 'work-item-id', repeatable: true, description: 'A work item to remove from the front-matter dependsOn; a bare work-item identifier such as WI-0001, a global work-item reference, or <name>/<WI>, each given once, that need not exist. The key is dropped when none is left. A value that is not declared removes nothing.', requiredWhen: 'no other edit option is given', global: false },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-new-edit/v1 JSON response.' },
  ],
  examples: [
    "sdlc work-item new edit --work-item WI-0001 --title 'Add a summary command'",
    'sdlc work-item new edit --work-item WI-0001 --request request.md --json',
    'sdlc work-item new edit --work-item WI-0001 --add-dependency WI-0002 --remove-dependency WI-0003',
  ],
  exitStatuses: [
    { code: 0, description: 'The request was edited and committed, or it already had this content and nothing was committed.' },
    {
      code: 1,
      description: '--work-item is missing or malformed, none of --title, --request, --add-dependency, and --remove-dependency is given, --title is empty, a dependency value is none of the accepted forms or is given twice, a <name> is unknown or ambiguous, a work item is given to both dependency options or an added one is the edited work item, has neither work-item-request.md nor work-item.json on the primary branch of its repository, is a local/ reference, or belongs to a repository that is not available or has neither an origin nor a committed binding, a dependency option is given for a legacy "# Title" request, the --request content begins with a front-matter block (a --- line, a YAML mapping, and a closing --- line), so the body must be passed alone, an option was given twice, the work item has no request or is qualified on master, the request or the edit result is not a valid request document, the edit cannot be committed, or an option or argument is not recognized.',
    },
  ],
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The values of a repeatable option, in the given order. */
function listOption(value: unknown): string[] {
  return value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(String);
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
        addDependencies: listOption(argv.addDependency),
        removeDependencies: listOption(argv.removeDependency),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.changed) console.log(`Edited the ${report.workItemId} request on master in ${report.requestPath} (${report.commit}).`);
      else console.log(`The ${report.workItemId} request on master already has this content; nothing was committed.`);
      return 0;
    },
  };
}
