import { access } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { registerDocumentedOptions } from '../../help.js';
import { BUNDLE_MANIFEST, resolveBundleHome } from '../../../core/bundle-install.js';
import { isCheckoutSdlc, readBinding, type RepositoryBinding } from '../../../core/repository-binding.js';
import { namedCheckout } from '../../../core/checkout-binding.js';
import { repositoryStartingDirectory } from '../../../core/repository-selection.js';
import { SKILL_FILE, bundleSkillPath, linkSkill, rememberSkillDirectories, skillState, toolDirectory, type SkillTool } from '../../../core/skill-links.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'skill install',
  summary: 'Link the SKILL.md of the bundle this repository is bound to into skill directories, and remember them.',
  synopsis: '[--dir <path>]... [--tool claude|cline] [--force]',
  description: [
    'Makes <dir>/SKILL.md a symbolic link to <home>/<id>/SKILL.md, where <id> is the bundle id of the .sdlc/binding.json nearest at or above the working directory (or the root of the repository that a leading `sdlc --repository <name>` selects), for each directory given, creating the directory when it is missing. --tool <tool> means ~/.<tool>/skills/sdlc, so --tool claude is ~/.claude/skills/sdlc and --tool cline is the same directory under the cline home; --dir accepts any directory, and for a directory inside the repository\'s working tree the command prints a note on standard error that the link is machine-specific and must not be committed. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'It reports one line per directory on standard output: created, unchanged (the link is current) or replaced. A symbolic link that points elsewhere, for example into a source checkout of sdlc, is replaced. A regular SKILL.md is refused with exit status 1 and nothing changes; with --force it is copied to <dir>/SKILL.md.sdlc.bak and replaced. Every directory given is remembered, as an absolute path and once, in <home>/skills.json, and `sdlc use`, `sdlc bind` and `sdlc bundle install` link the remembered directories again to the bundle they select, so the links follow the bundle. `sdlc skill status` shows them. <home>/config.json is not written, and nothing is read from standard input.',
    'In a repository bound to an sdlc checkout (`sdlc bind --checkout`), <dir>/SKILL.md links to <checkout>/SKILL.md instead, and `sdlc bind --checkout` links the remembered directories again to it.',
    'Without a binding the command exits 3 with the line `sdlc: no sdlc binding for <path>; fix: sdlc bind`; with neither --dir nor --tool it is a usage error (exit status 2). See the section "Skill links" of README.md.',
  ],
  options: [
    { name: 'dir', type: 'string', placeholder: 'path', repeatable: true, description: 'A skill directory to link. At least one of --dir and --tool is required.' },
    { name: 'tool', type: 'string', placeholder: 'claude|cline', description: 'The skill directory of a tool, ~/.<tool>/skills/sdlc: claude or cline.' },
    { name: 'force', type: 'boolean', default: false, description: 'Replace a regular SKILL.md after copying it to SKILL.md.sdlc.bak.' },
  ],
  examples: ['sdlc skill install --tool claude', 'sdlc skill install --dir ~/skills/sdlc --force'],
  exitStatuses: [
    { code: 0, description: 'Every directory was linked or already was.' },
    { code: 1, description: 'A SKILL.md is a regular file and --force is not given, the bound bundle is not installed, or a link could not be written.' },
    { code: 2, description: 'Neither --dir nor --tool is given, --tool is repeated or not claude or cline, or an argument is not recognized.' },
    { code: 3, description: 'There is no .sdlc/binding.json at or above the working directory.' },
  ],
};

/** The errno code of a failed file operation, or `error`. */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'error';
}

function usage(line: string): number {
  console.error(line);
  return 2;
}

/** The root and `sdlc` member of the nearest binding at or above `directory`; undefined when there is none. */
async function nearestBinding(directory: string): Promise<{ readonly root: string; readonly sdlc: RepositoryBinding['sdlc'] } | undefined> {
  for (let current = directory; ; current = dirname(current)) {
    const reading = await readBinding(current);
    if (reading.status === 'bound') return { root: current, sdlc: reading.binding.sdlc };
    if (dirname(current) === current) return undefined;
  }
}

export default function createSkillInstallCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'skill install',
    describe: HELP.summary,
    help: HELP,
    parseFailureExitCode: 2,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const force = argv.force === true;
      if (Array.isArray(argv.force)) return usage('sdlc: --force was given twice; fix: give it once');
      if (Array.isArray(argv.tool)) return usage('sdlc: --tool was given twice; fix: give it once, as in sdlc skill install --tool claude');
      const given = (Array.isArray(argv.dir) ? argv.dir : argv.dir === undefined ? [] : [argv.dir]).map(String);
      if (given.some((entry) => entry === '')) return usage('sdlc: --dir needs a path; fix: sdlc skill install --dir <path>');
      if (argv.tool !== undefined && argv.tool !== 'claude' && argv.tool !== 'cline') return usage(`sdlc: unknown tool ${JSON.stringify(String(argv.tool))}; fix: sdlc skill install --tool claude (or cline)`);
      if (given.length === 0 && argv.tool === undefined) return usage('sdlc: skill install needs a directory; fix: sdlc skill install --tool claude (or --dir <path>)');
      const directories = [...(argv.tool === undefined ? [] : [toolDirectory(argv.tool as SkillTool)]), ...given.map((entry) => resolve(entry))];
      const unique = directories.filter((entry, index) => directories.indexOf(entry) === index);

      const here = repositoryStartingDirectory();
      const binding = await nearestBinding(here);
      if (binding === undefined) {
        console.error(`sdlc: no sdlc binding for ${here}; fix: sdlc bind`);
        return 3;
      }
      const home = resolveBundleHome();
      const { sdlc } = binding;
      let target: string;
      if (isCheckoutSdlc(sdlc)) {
        const checkout = namedCheckout(binding.root, sdlc.directory).directory;
        target = join(checkout, SKILL_FILE);
        if (!(await access(target).then(() => true, () => false))) {
          console.error(`sdlc: the checkout ${checkout} has no ${SKILL_FILE}; fix: sdlc bind --checkout <directory of an sdlc checkout>`);
          return 1;
        }
      } else {
        if (!(await access(join(home, sdlc.id, BUNDLE_MANIFEST)).then(() => true, () => false))) {
          console.error(`sdlc: bundle ${sdlc.id} is not installed in ${home}; fix: sdlc bundle install --bundle <directory>`);
          return 1;
        }
        target = bundleSkillPath(home, sdlc.id);
      }

      // Refuse before anything changes: a regular SKILL.md without --force makes the whole command change nothing.
      if (!force) {
        for (const directory of unique) {
          if ((await skillState(directory, target)).state === 'copy') {
            console.error(`sdlc: ${join(directory, SKILL_FILE)} is a regular file, not a link; fix: sdlc skill install --dir ${directory} --force`);
            return 1;
          }
        }
      }
      for (const directory of unique) {
        if (directory === binding.root || directory.startsWith(`${binding.root}${sep}`)) {
          console.error(`sdlc: note: ${directory} is inside the repository ${binding.root}; the link is machine-specific, so do not commit it`);
        }
      }
      const lines: string[] = [];
      let linking = unique[0] ?? '';
      try {
        for (const directory of unique) {
          linking = directory;
          lines.push(`${await linkSkill(directory, target, force)} ${join(directory, SKILL_FILE)}`);
        }
      } catch (error) {
        if (error instanceof DiscoveryError) {
          console.error(error.message);
          return 1;
        }
        console.error(`sdlc: ${join(linking, SKILL_FILE)} cannot be linked (${errorCode(error)}); fix: make ${linking} a directory that you can write, or choose another with sdlc skill install --dir <path>`);
        return 1;
      }
      try {
        await rememberSkillDirectories(home, unique);
      } catch (error) {
        if (error instanceof DiscoveryError) {
          console.error(error.message);
          return 1;
        }
        console.error(`sdlc: ${join(home, 'skills.json')} cannot be written (${errorCode(error)}); fix: make ${home} a directory that you can write, then run sdlc skill install again`);
        return 1;
      }
      for (const line of lines) console.log(line);
      return 0;
    },
  };
}
