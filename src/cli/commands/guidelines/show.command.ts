import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { parseRepositoryGuidelines, type GuidelinesClause, type GuidelinesEscalationClause, type GuidelinesFrontMatter, type RepositoryGuidelines } from '../../../core/repository-guidelines.js';
import { GUIDELINES_PATH, gitOutput, readPrimaryBranchFile } from './validate.command.js';

export const GUIDELINES_SHOW_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-guidelines-show/v1';

export type GuidelinesShowView = 'current' | 'future' | 'all' | 'history';

/** One clause as the response and the human output give it. */
export interface ShownClause {
  readonly id: string;
  readonly text: string;
}

/** One escalation area (WI-0272) as the `--all` response and output give it: the clause and the globs of its Paths line. */
export interface ShownEscalationArea extends ShownClause {
  readonly paths: readonly string[];
}

export interface GuidelinesShowCommit {
  readonly commit: string;
  readonly subject: string;
}

/** The response of `guidelines show --json`; each form holds exactly the parts it prints. */
export interface GuidelinesShowResponse {
  readonly schema: typeof GUIDELINES_SHOW_SCHEMA;
  readonly branch: string;
  readonly path: string;
  readonly view: GuidelinesShowView;
  readonly frontMatter?: GuidelinesFrontMatter;
  readonly vision?: { readonly now?: string; readonly direction?: string };
  readonly scope?: readonly ShownClause[];
  readonly bounds?: readonly ShownClause[];
  readonly constraints?: readonly ShownClause[];
  readonly roadmap?: { readonly now?: readonly ShownClause[]; readonly next?: readonly ShownClause[]; readonly later?: readonly ShownClause[]; readonly notPlanned?: readonly ShownClause[] };
  readonly escalationAreas?: readonly ShownEscalationArea[];
  readonly changeLog?: string;
  readonly commits?: readonly GuidelinesShowCommit[];
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'guidelines show',
  summary: 'Show the current or the future vision and roadmap of the repository guidelines.',
  description: [
    'Reads .docs/repository-guidelines.md from the committed tree of the primary branch (master, otherwise main), never from the working tree, the index or the checked-out branch, and changes nothing. Without an option it prints the version, the owner, the date of the last update, "Vision / Now", the clauses of Scope, Bounds and Constraints, and "Roadmap / Now".',
    '--future prints "Vision / Direction" and the clauses of "Roadmap / Next", "Roadmap / Later" and "Roadmap / Not planned". --all prints everything the file holds, including the change log. --history prints the change log and the commits that changed the file on the primary branch, newest first, each as its commit and its subject. --future, --all and --history are alternatives.',
    'A file that does not exist on the primary branch, or does not validate against the guidelines format (see "sdlc guidelines validate"), is one line on stderr and exit status 1. To read another registered repository, put --repository <name> before the command: sdlc --repository <name> guidelines show.',
  ],
  options: [
    { name: 'future', type: 'boolean', default: false, description: 'Print the future vision and roadmap: Vision / Direction and Roadmap / Next, Later and Not planned.' },
    { name: 'all', type: 'boolean', default: false, description: 'Print everything the file holds, including the change log.' },
    { name: 'history', type: 'boolean', default: false, description: 'Print the change log and the commits that changed the file on the primary branch.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-guidelines-show/v1 JSON response.' },
  ],
  examples: [
    'sdlc guidelines show',
    'sdlc guidelines show --future',
    'sdlc guidelines show --all --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The guidelines were printed.' },
    {
      code: 1,
      description: 'The guidelines file does not exist on the primary branch or does not validate, more than one of --future, --all and --history is given, an option is given twice, the working directory is not in a Git repository, or an option or argument is not recognized.',
    },
  ],
};

const areas = (list: readonly GuidelinesEscalationClause[]): ShownEscalationArea[] => list.map(({ id, text, paths }) => ({ id, text, paths: [...paths] }));
const clauses = (list: readonly GuidelinesClause[]): ShownClause[] => list.map(({ id, text }) => ({ id, text }));

/** The response for one form: only the parts that form prints. */
export function buildShowResponse(
  view: GuidelinesShowView,
  branch: string,
  guidelines: RepositoryGuidelines,
  commits: readonly GuidelinesShowCommit[] = [],
): GuidelinesShowResponse {
  const head = { schema: GUIDELINES_SHOW_SCHEMA, branch, path: GUIDELINES_PATH, view } as const;
  const { frontMatter, vision, roadmap, changeLog } = guidelines;
  if (view === 'history') return { ...head, changeLog, commits: [...commits] };
  if (view === 'future') {
    return { ...head, vision: { direction: vision.direction }, roadmap: { next: clauses(roadmap.next), later: clauses(roadmap.later), notPlanned: clauses(roadmap.notPlanned) } };
  }
  const current = {
    scope: clauses(guidelines.clauses.scope),
    bounds: clauses(guidelines.clauses.bounds),
    constraints: clauses(guidelines.clauses.constraints),
  };
  if (view === 'all') {
    return {
      ...head,
      frontMatter: frontMatter!,
      vision: { now: vision.now, direction: vision.direction },
      ...current,
      roadmap: { now: clauses(roadmap.now), next: clauses(roadmap.next), later: clauses(roadmap.later), notPlanned: clauses(roadmap.notPlanned) },
      escalationAreas: areas(guidelines.clauses.escalation),
      changeLog,
    };
  }
  return { ...head, frontMatter: frontMatter!, vision: { now: vision.now }, ...current, roadmap: { now: clauses(roadmap.now) } };
}

const NONE = '(none)';

/** The human output of a response: a header line, then each part under a label that names its heading. */
export function formatShow(response: GuidelinesShowResponse): string[] {
  const lines = [`${response.path} on ${response.branch}`];
  const part = (label: string, body: readonly string[]): void => {
    lines.push('', label, ...(body.length === 0 ? [NONE] : body));
  };
  const prose = (text: string | undefined): string[] => (text === undefined || text === '' ? [] : text.split('\n'));
  const list = (items: readonly ShownClause[] | undefined): string[] => (items ?? []).map(({ id, text }) => `${id}: ${text}`);
  if (response.frontMatter) {
    lines.push(`Version: ${response.frontMatter.version}`, `Updated: ${response.frontMatter.updated}`, `Owner: ${response.frontMatter.owner}`);
  }
  // The parts come in the order of the file.
  if (response.vision?.now !== undefined) part('Vision / Now', prose(response.vision.now));
  if (response.vision?.direction !== undefined) part('Vision / Direction', prose(response.vision.direction));
  if (response.scope) part('Scope', list(response.scope));
  if (response.bounds) part('Bounds', list(response.bounds));
  if (response.constraints) part('Constraints', list(response.constraints));
  if (response.roadmap?.now) part('Roadmap / Now', list(response.roadmap.now));
  if (response.roadmap?.next) part('Roadmap / Next', list(response.roadmap.next));
  if (response.roadmap?.later) part('Roadmap / Later', list(response.roadmap.later));
  if (response.roadmap?.notPlanned) part('Roadmap / Not planned', list(response.roadmap.notPlanned));
  if (response.escalationAreas) {
    part('Escalation areas', response.escalationAreas.flatMap(({ id, text, paths }) => [`${id}: ${text}`, ...(paths.length > 0 ? [`  Paths: ${paths.join(', ')}`] : [])]));
  }
  if (response.changeLog !== undefined) part('Change log', prose(response.changeLog));
  if (response.commits) part(`Commits that changed ${response.path} on ${response.branch}, newest first`, response.commits.map(({ commit, subject }) => `${commit} ${subject}`));
  return lines;
}

/** The commits of the primary branch that changed the guidelines file, newest first. */
async function readCommits(root: string, branch: string): Promise<GuidelinesShowCommit[]> {
  const output = await gitOutput(root, ['-c', 'log.showSignature=false', 'log', '--format=%H %s', `refs/heads/${branch}`, '--', GUIDELINES_PATH]);
  if (output === undefined) throw new Error(`The commits that changed ${GUIDELINES_PATH} on branch ${branch} could not be read.`);
  return output.split('\n').filter((line) => line.length > 0).map((line) => {
    const space = line.indexOf(' ');
    return { commit: line.slice(0, space), subject: line.slice(space + 1) };
  });
}

const oneLine = (text: string): string => text.replace(/\s+/gu, ' ').trim();

export default function createGuidelinesShowCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'guidelines show',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const refuse = (message: string): number => {
        console.error(message);
        return 1;
      };
      for (const name of ['future', 'all', 'history', 'json']) {
        if (Array.isArray(argv[name])) return refuse(`Duplicate --${name} option.`);
      }
      const views = (['future', 'all', 'history'] as const).filter((name) => argv[name] === true);
      if (views.length > 1) return refuse(`${views.map((name) => `--${name}`).join(' and ')} are alternatives: give only one of --future, --all and --history.`);
      const view: GuidelinesShowView = views[0] ?? 'current';

      const root = (await resolveCommandContext(undefined)).repositoryRoot;
      const read = await readPrimaryBranchFile(root);
      if (read.finding !== undefined || read.branch === null || read.source === undefined) return refuse(read.finding ?? `${GUIDELINES_PATH} does not exist.`);
      const guidelines = parseRepositoryGuidelines(read.source);
      if (guidelines.findings.length > 0 || guidelines.frontMatter === undefined) {
        const count = guidelines.findings.length;
        return refuse(`${GUIDELINES_PATH} on ${read.branch} does not validate: ${count} ${count === 1 ? 'finding' : 'findings'}, the first is "${oneLine(guidelines.findings[0] ?? 'the front matter is not valid')}"; run "sdlc guidelines validate" for all of them.`);
      }
      const commits = view === 'history' ? await readCommits(root, read.branch) : [];
      const response = buildShowResponse(view, read.branch, guidelines, commits);
      if (argv.json === true) console.log(JSON.stringify(response, null, 2));
      else console.log(formatShow(response).join('\n'));
      return 0;
    },
  };
}
