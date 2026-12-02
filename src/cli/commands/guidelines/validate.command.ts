import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { parseRepositoryGuidelines } from '../../../core/repository-guidelines.js';

const execFileAsync = promisify(execFile);

/** The file in which a repository records its guidelines, relative to the repository root. */
export const GUIDELINES_PATH = '.docs/repository-guidelines.md';
export const GUIDELINES_VALIDATE_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-guidelines-validate/v1';
/** The primary branches, in the order they are chosen: `master` when it exists, otherwise `main`. */
const PRIMARY_BRANCHES = ['master', 'main'] as const;
const MAX_GUIDELINES_BYTES = 64 * 1024 * 1024;

export interface GuidelinesValidateReport {
  readonly schema: typeof GUIDELINES_VALIDATE_SCHEMA;
  /** The primary branch whose committed tree was read; null with --file. */
  readonly branch: string | null;
  readonly path: string;
  readonly valid: boolean;
  readonly findings: readonly string[];
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'guidelines validate',
  summary: 'Validate the repository guidelines file against the guidelines format.',
  description: [
    'Checks .docs/repository-guidelines.md in the committed tree of the primary branch (master, otherwise main), never the working tree, the index or the checked-out branch, or the file given with --file, against the guidelines format: the front matter (version, updated, owner and no other key), the sections Vision, Scope, Bounds, Constraints, Roadmap and Change log in order with the subsections of Vision and Roadmap, and the clauses SCOPE-n, BOUND-n, CONSTRAINT-n and ROADMAP-n, each in its own section and unique across the file.',
    'Without --json, a valid file prints one line on stdout and each finding is printed on stderr as `Finding: <finding>`. A missing file is one finding that names its path. The command changes nothing.',
  ],
  options: [
    { name: 'file', type: 'string', placeholder: 'path', description: 'Validate this file, relative to the working directory, instead of .docs/repository-guidelines.md on the primary branch.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-guidelines-validate/v1 JSON report.' },
  ],
  examples: [
    'sdlc guidelines validate',
    'sdlc guidelines validate --file draft-guidelines.md --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The guidelines file validates.' },
    {
      code: 1,
      description: 'The guidelines file does not validate or does not exist, --file is empty or given twice, the working directory is not in a Git repository (without --file), or an option or argument is not recognized.',
    },
  ],
};

/** The standard output of `git -C root <args>`, or undefined when git fails. Shared with `guidelines show`. */
export async function gitOutput(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: MAX_GUIDELINES_BYTES })).stdout;
  } catch {
    return undefined;
  }
}

/** The guidelines file of the committed tree of the primary branch: its branch and text, or one finding. Shared with `guidelines show`. */
export async function readPrimaryBranchFile(root: string): Promise<{ branch: string | null; source?: string; finding?: string }> {
  for (const branch of PRIMARY_BRANCHES) {
    if (await gitOutput(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) === undefined) continue;
    const entry = await gitOutput(root, ['ls-tree', '-z', `refs/heads/${branch}`, '--', GUIDELINES_PATH]);
    if (entry === undefined) return { branch, finding: `${GUIDELINES_PATH} could not be listed on branch ${branch}.` };
    if (entry === '') return { branch, finding: `${GUIDELINES_PATH} does not exist in the committed tree of branch ${branch}.` };
    if (!/^\d+ blob /u.test(entry)) return { branch, finding: `${GUIDELINES_PATH} on branch ${branch} is not a file.` };
    const source = await gitOutput(root, ['cat-file', 'blob', `refs/heads/${branch}:${GUIDELINES_PATH}`]);
    return source === undefined ? { branch, finding: `${GUIDELINES_PATH} on branch ${branch} could not be read.` } : { branch, source };
  }
  return { branch: null, finding: `${GUIDELINES_PATH} does not exist: the repository has neither a master nor a main branch.` };
}

/** The file given with --file: its text, or one finding that names the path as given. */
async function readGivenFile(path: string): Promise<{ source?: string; finding?: string }> {
  try {
    return { source: await readFile(resolve(process.cwd(), path), 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { finding: code === 'ENOENT' ? `${path} does not exist.` : `${path} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function validateGuidelines(file: string | undefined): Promise<GuidelinesValidateReport> {
  const read = file === undefined
    ? await readPrimaryBranchFile((await resolveCommandContext(undefined)).repositoryRoot)
    : { branch: null, ...await readGivenFile(file) };
  const path = file ?? GUIDELINES_PATH;
  const findings = read.finding !== undefined ? [read.finding] : [...parseRepositoryGuidelines(read.source ?? '').findings];
  return { schema: GUIDELINES_VALIDATE_SCHEMA, branch: read.branch, path, valid: findings.length === 0, findings };
}

export default function createGuidelinesValidateCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'guidelines validate',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.file)) throw new DiscoveryError('Duplicate --file option.');
      if (argv.file !== undefined && (typeof argv.file !== 'string' || argv.file.trim().length === 0)) throw new DiscoveryError('--file requires a path.');
      const report = await validateGuidelines(argv.file as string | undefined);
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else if (report.valid) console.log(report.branch === null ? `${report.path} is valid.` : `${report.path} on ${report.branch} is valid.`);
      else {
        console.log(`${report.branch === null ? report.path : `${report.path} on ${report.branch}`} is not valid: ${report.findings.length} ${report.findings.length === 1 ? 'finding' : 'findings'}.`);
        for (const finding of report.findings) console.error(`Finding: ${finding}`);
      }
      return report.valid ? 0 : 1;
    },
  };
}
