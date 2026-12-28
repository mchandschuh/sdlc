import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { createWorkItemNew, createWorkItemNewFromFile, dependsOnValues, priorityValue, type WorkItemNewReport } from '../../../core/work-item-new.js';
import { overridesFromOptions } from '../../../core/work-item-overrides.js';
import { REQUEST_PRIORITIES } from '../../../core/work-item-request.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item new',
  summary: 'Create and commit a work-item request on master.',
  synopsis: '(--title <title> --authored-by <author> --from-repository <repository> | --file <file-path>) [--request <request | file path>] [--priority <priority>] [--depends-on <work-item-id>]... [--message-line <text>]... [--override <pointer>=<json>]... [--repository-root <path>] [--json]',
  description: [
    'Allocates the next identifier from the work-item directories on master (WI- and four digits through WI-9999, then plain digits, as in WI-10000), writes .docs/work-items/<id>/work-item-request.md as a front-matter document with the title, the priority, the author (authoredBy), the repository the request comes from (fromRepository), and the --depends-on work items as dependsOn and the --override values as workItemOverrides when any are given, and the request as its body, and commits only that file to master.',
    'A --depends-on value is a bare work-item identifier of this repository, or names a work item of another registered repository as a global work-item reference (sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>) or as <name>/<WI>, where <name> is the registry id or directory name that --repository takes. A dependency on another repository is declared this way, not only written as prose in the request. The global reference is what is stored, with the repository\'s normalized origin as <repository-id>, or the repositoryId of its committed .sdlc/binding.json when it has no origin; a value that names this repository is stored as the bare identifier. The named work item must exist, as a request or with a work-item.json, on the primary branch of its registered checkout.',
    'An --override forces a value of the work-item.json that planning writes: workItemOverrides mirrors work-item.json, the planner writes every override (objects merge, arrays and scalars replace), and work-item validate reports an overridden value work-item.json does not contain. The work-item ID, status, request, context.branch.created, title and priority cannot be overridden, a value the work-item/v4 schema rejects at its place is refused, and --depends-on cannot be combined with an override of /dependsOn.',
    'With --file, the file must be a complete front-matter request document that holds a title, a priority, authoredBy, and fromRepository, and optionally a dependsOn and a workItemOverrides, whose overrides are checked as --override values are; it is committed unchanged as the request, and its title names the commit. --file cannot be combined with --title, --authored-by, --from-repository, --request, --priority, --depends-on, or --override.',
  ],
  options: [
    // Not global: `work-item new edit` is nested under this command and must not inherit the conditionally required title.
    { name: 'title', type: 'string', placeholder: 'title', description: 'Work-item title.', requiredWhen: '--file is not given', global: false },
    // Not global either: the nested edit keeps the origin a request was written with and accepts no origin option.
    { name: 'authored-by', type: 'string', placeholder: 'author', description: 'Who wrote the request, for example the filing agent\'s name; written as authoredBy.', requiredWhen: '--file is not given', global: false },
    { name: 'from-repository', type: 'string', placeholder: 'repository', description: 'The repository the request comes from, for example its directory name; written as fromRepository.', requiredWhen: '--file is not given', global: false },
    { name: 'request', type: 'string', placeholder: 'request | file path', description: 'Request text, or the path of a file that contains it.' },
    // Not global either: the nested edit has no priority and must reject `--priority` as unknown.
    { name: 'priority', type: 'string', placeholder: 'priority', description: `Request priority, one of ${REQUEST_PRIORITIES.join(', ')}; medium when omitted.`, global: false },
    // Not global either: the nested edit has no dependencies and must reject `--depends-on` as unknown.
    { name: 'depends-on', type: 'string', placeholder: 'work-item-id', repeatable: true, description: 'A work item the request depends on, written to the front-matter dependsOn in the given order; a bare work-item identifier such as WI-0001, a global work-item reference, or <name>/<WI> of a registered repository, each work item given once.', global: false },
    // Not global either: the nested edit makes no request commit of this kind and must reject `--message-line` as unknown.
    {
      name: 'message-line',
      type: 'string',
      placeholder: 'text',
      repeatable: true,
      description: 'A line added to the request commit message, after the subject and a blank line, in the given order; the request document and the subject do not change. The request filer uses it for its Request-Draft line. Allowed with --title and with --file.',
      global: false,
    },
    // Not global either: the nested edit does not edit overrides and must reject `--override` as unknown.
    {
      name: 'override',
      type: 'string',
      placeholder: 'pointer>=<json',
      repeatable: true,
      description: 'A value the work-item.json planning writes must contain, written to the front-matter workItemOverrides. The pointer has the syntax of work-item data --path, and the value is JSON, so a string value is written as a quoted JSON string, such as --override \'/context/mergeTarget/branch="master"\'. Each pointer is given once and none lies below another.',
      global: false,
    },
    // Not global either: `--file` belongs to `work-item new` only.
    { name: 'file', type: 'string', placeholder: 'file-path', description: 'A front-matter work-item-request.md document to commit unchanged as the request.', global: false },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-work-item-new/v1 JSON response.' },
  ],
  examples: [
    "sdlc work-item new --title 'Add a summary command' --authored-by sdlc-steward --from-repository sdlc",
    "sdlc work-item new --title 'Add a command' --authored-by sdlc-steward --from-repository sdlc --request bug.md --json",
    "sdlc work-item new --title 'Plan after it' --authored-by sdlc-steward --from-repository sdlc --depends-on WI-0001",
    "sdlc work-item new --title 'Pin it' --authored-by sdlc-steward --from-repository sdlc --override '/objective=\"Pin\"'",
    "sdlc work-item new --title 'Tag it' --authored-by sdlc-steward --from-repository sdlc --message-line 'Tag: it'",
    'sdlc work-item new --file work-item-request.md --json',
    "sdlc work-item new --title 'Use it' --authored-by sdlc-steward --from-repository sdlc --depends-on other/WI-0002",
  ],
  exitStatuses: [
    { code: 0, description: 'The request was created and committed.' },
    {
      code: 1,
      description: '--title, --authored-by, or --from-repository is missing or empty without --file, or --authored-by or --from-repository spans more than one line, --priority is not a known priority, a --depends-on value is none of the accepted forms or names one work item twice, a --depends-on value or an entry of the dependsOn of a --file document names a work item that has neither work-item-request.md nor work-item.json on the primary branch of its repository, a repository that is unknown, ambiguous or not available, or one that has neither an origin nor a committed binding, or is a local/ reference, an --override is malformed or sets a member that cannot be overridden or a value the work-item/v4 schema rejects, --depends-on or a dependsOn is combined with an override of /dependsOn, the --request content begins with a front-matter block (a --- line, a YAML mapping, and a closing --- line), so the body must be passed alone, --file is empty, is not a regular file, is not a front-matter request document that states its origin, or is combined with --title, --authored-by, --from-repository, --request, --priority, --depends-on, or --override, an option was given twice, the request cannot be created or committed, or an option or argument is not recognized.',
    },
  ],
};

/** The origin options (WI-0150): demanded without --file, refused with it. */
const ORIGIN_OPTIONS = ['authored-by', 'from-repository'] as const;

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
      for (const name of ORIGIN_OPTIONS) {
        if (Array.isArray(argv[name])) throw new DiscoveryError(`Duplicate --${name} option.`);
      }
      const dependsOnOption = argv.dependsOn;
      const dependsOn = dependsOnOption === undefined ? [] : (Array.isArray(dependsOnOption) ? dependsOnOption : [dependsOnOption]).map(String);
      const messageLineOption = argv.messageLine;
      const messageLines = messageLineOption === undefined ? [] : (Array.isArray(messageLineOption) ? messageLineOption : [messageLineOption]).map(String);
      const overrideOption = argv.override;
      const overrideValues = overrideOption === undefined ? [] : (Array.isArray(overrideOption) ? overrideOption : [overrideOption]).map(String);
      if (argv.file !== undefined) {
        // The file supplies the title, the origin, the priority, the dependencies, the overrides, and the body; a second source for any of them is refused.
        const combined = (['title', ...ORIGIN_OPTIONS, 'request', 'priority', 'dependsOn', 'override'] as const).filter((name) => argv[name] !== undefined)
          .map((name) => (name === 'dependsOn' ? '--depends-on' : `--${name}`));
        if (combined.length > 0) throw new DiscoveryError(`--file cannot be combined with ${combined.join(', ')}.`);
        const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
        return print(await createWorkItemNewFromFile(context.repositoryRoot, String(argv.file), messageLines), argv.json === true);
      }
      if (argv.title === undefined) throw new DiscoveryError('Missing required argument: title');
      if (typeof argv.title !== 'string' || argv.title.trim().length === 0) throw new DiscoveryError(renderUsage(HELP));
      const missing = ORIGIN_OPTIONS.filter((name) => argv[name] === undefined);
      if (missing.length > 0) throw new DiscoveryError(`Missing required argument${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
      const origin = { authoredBy: String(argv['authored-by']), fromRepository: String(argv['from-repository']) };
      const priority = priorityValue(argv.priority === undefined ? undefined : String(argv.priority));
      const dependencies = dependsOnValues(dependsOn);
      const overrides = overridesFromOptions(overrideValues);
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await createWorkItemNew(context.repositoryRoot, argv.title, origin, typeof argv.request === 'string' ? argv.request : undefined, priority, dependencies, overrides, messageLines);
      return print(report, argv.json === true);
    },
  };
}

function print(report: WorkItemNewReport, json: boolean): number {
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(`Created ${report.workItemId} in ${report.requestPath} (${report.commit}).`);
  return 0;
}