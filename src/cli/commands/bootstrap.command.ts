import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions } from '../help.js';
import { DiscoveryError } from '../../core/discovery.js';
import { checkNoticePath, NOTICE_PATH, NOTICE_TEMPLATE_PATH, writeNotice } from '../../core/repository-notice.js';

const execFileAsync = promisify(execFile);

const DEFAULT_PATH = 'scripts/install.mjs';
/** The template of the setup script, relative to the sdlc root (a checkout or an installed bundle) that runs the command. */
const TEMPLATE_PATH = 'scripts/bootstrap-template.mjs';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bootstrap',
  summary: 'Write the repository\'s own setup script, which installs the sdlc it is bound to.',
  synopsis: '[--path <file>]',
  description: [
    'Writes the setup script into the repository that holds the working directory: one executable Node.js file, a byte copy of scripts/bootstrap-template.mjs of the sdlc installation that runs this command, at scripts/install.mjs or at the repository-relative --path. It uses Node.js built-in modules only and holds no sdlc code and no path into an sdlc installation. The command makes no commit; commit the file with the repository. Its header names its terms, the Repository Files permission in the LICENSE of sdlc: it may be copied, run and redistributed with the repository, while using the sdlc it installs needs permission. The command also writes SDLC-NOTICE.md, the notice with those terms, into the repository root when it is missing or outdated; commit both.',
    'A teammate runs the script once in a fresh clone: `node scripts/install.mjs`. It reads .sdlc/binding.json and does nothing to the bundle when <home>/<id> is already installed with the pinned hash (it then uses no network). Otherwise, after a one-time trust decision (the allow-list <home>/trusted-sources.json, --yes, or an answer to its prompt; --ci never asks), it obtains sdlc from --sdlc <path> (an sdlc checkout at the pinned commit), else from the first archive of the binding (a download whose sha256 must equal the pinned one), else by a git clone of the binding\'s source URL checked out at the pinned commit, builds a checkout into a temporary directory, compares the content hash with the pin, installs the bundle atomically, and sets the clone up with `install.mjs --from-bundle` of the installed bundle (the shim in <home>/bin, the registry entry, the Git hooks and the .claude/.scratch/ line in info/exclude). It removes its temporary directory on success, on failure and on SIGINT, SIGTERM and SIGHUP. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'The script takes --sdlc <path>, --offline, --ci, --yes, --print-id and --help, and exits 2 for an invalid binding, 10 for a missing bundle while offline, 11 for an authentication failure, 12 for a commit mismatch, 13 for a hash or integrity mismatch, 14 for a build failure, 15 for an untrusted source, 16 for an unsupported Node.js, and 1 for any other failure; `node scripts/install.mjs --help` lists them.',
    'A file already at the path with the same bytes is left as it is. The command refuses with one line on standard error, and writes nothing, for a working directory outside a Git repository, an absolute --path, a --path that leaves the repository, a file at the path with other bytes, which is never replaced, a SDLC-NOTICE.md that is not an sdlc notice, and a Git ignore rule or export-ignore attribute that hides it.',
  ],
  options: [
    { name: 'path', type: 'string', placeholder: 'file', description: `Repository-relative path of the script to write; ${DEFAULT_PATH} by default.` },
  ],
  examples: [
    'sdlc bootstrap',
    'sdlc bootstrap --path tools/setup.mjs',
  ],
  exitStatuses: [
    { code: 0, description: 'The script was written, or the file at the path already has its bytes.' },
    { code: 1, description: 'A refusal listed above applies, the template is missing, or an option or argument is not recognized.' },
  ],
};

/** The sdlc root of the running CLI, two levels above its compiled commands (`dist/cli/commands` or `src/cli/commands`). */
function sdlcRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

async function repositoryRootOf(directory: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    const root = stdout.trim();
    if (root !== '') return root;
  } catch {
    // Reported below.
  }
  throw new DiscoveryError(`${directory} is not inside a Git repository, so there is no repository to write the setup script into.`);
}

async function existingFile(path: string): Promise<Buffer | undefined> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) throw new DiscoveryError(`${path} exists and is not a regular file; the setup script is not written over it.`);
    return await readFile(path);
  } catch (error) {
    if (error instanceof DiscoveryError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export default function createBootstrapCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bootstrap',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.path)) throw new DiscoveryError('Duplicate --path option.');
      const requested = argv.path === undefined ? DEFAULT_PATH : argv.path;
      if (typeof requested !== 'string' || requested.trim() === '') throw new DiscoveryError('--path requires a repository-relative file path.');
      if (isAbsolute(requested)) throw new DiscoveryError(`--path ${requested} is an absolute path; give a path relative to the repository root.`);

      const root = await repositoryRootOf(process.cwd());
      const target = resolve(root, requested);
      const inside = relative(root, target);
      if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new DiscoveryError(`--path ${requested} leaves the repository ${root}.`);

      let template: Buffer;
      try {
        template = await readFile(join(sdlcRoot(), TEMPLATE_PATH));
      } catch {
        throw new DiscoveryError(`The template ${TEMPLATE_PATH} is missing from the sdlc installation that runs this command.`);
      }

      const existing = await existingFile(target);
      if (existing !== undefined && !existing.equals(template)) throw new DiscoveryError(`${inside} already exists with other bytes; the setup script is not written over it. Remove it or choose another --path.`);
      const notice = await readFile(join(sdlcRoot(), NOTICE_TEMPLATE_PATH), 'utf8').catch(() => undefined);
      if (notice === undefined) throw new DiscoveryError(`The template ${NOTICE_TEMPLATE_PATH} is missing from the sdlc installation that runs this command.`);
      await checkNoticePath(root);
      if (await writeNotice(root, notice)) console.log(`wrote ${NOTICE_PATH}, the terms of the files sdlc writes; commit it with the setup script.`);
      if (existing === undefined) {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, template, { flag: 'wx' });
        await chmod(target, 0o755);
        console.log(`wrote ${inside}; run it with \`node ${inside}\` in a fresh clone, and commit it.`);
        return 0;
      }
      await chmod(target, 0o755);
      console.log(`${inside} already holds the setup script; nothing to write.`);
      return 0;
    },
  };
}
