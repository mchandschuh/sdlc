import { isAbsolute, join } from 'node:path';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { DiscoveryError } from '../../core/discovery.js';
import { bindCheckout, bindRepository } from '../../core/repository-bind.js';
import { relinkRememberedSkills, relinkRememberedSkillsTo, SKILL_FILE } from '../../core/skill-links.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bind',
  summary: 'Bind the repository to an installed sdlc bundle or to a local sdlc checkout.',
  synopsis: '(<id> [--allow-downgrade] | --checkout [<directory>] [--no-commit])',
  description: [
    'Binds the repository that holds the working directory to the installed bundle <id> (<semVer>-<hash12>) as `scripts/install.mjs --bind` does: .sdlc/binding.json is written with the sdlc fields of the bundle\'s manifest and the source of its source record <home>/sources/<id>.json, keeping the repositoryId of the binding it replaces (a new random one otherwise), scripts/init.mjs, the repository\'s init script, is written as an executable byte copy of scripts/init-template.mjs of this sdlc installation, SDLC-NOTICE.md, the sdlc notice, is written as a byte copy of its scripts/notice-template.md, and one commit on main or master adds them and removes the legacy pin .sdlc/version.json and the six .sdlc/scripts/*.mjs entry scripts where they are committed. A bind to another bundle refreshes the init scripts and the notice in the same commit. The registry then lists the repository under the binding\'s repositoryId. <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.',
    'The init script is what a clone evaluates, as `eval "$(node scripts/init.mjs)"`: it installs the bound bundle when the machine lacks it and puts `sdlc` on the PATH of that terminal. A repository already bound to that bundle gets no commit when both init scripts (scripts/init.mjs and scripts/init.sh, below) have their templates\' bytes and are executable and the notice has its template\'s, and otherwise one commit that adds or updates only those files, leaving .sdlc/binding.json and its repositoryId as they were. The command refuses with one line on standard error, and changes nothing, for an id that is not a bundle id or not installed, an installed bundle without a source record, the sdlc repository itself (a repository whose committed package.json is the sdlc package and that commits schemas/), a branch other than main or master, a detached HEAD, uncommitted changes to .sdlc/binding.json, a legacy path, an init script or SDLC-NOTICE.md, a scripts/init.mjs at HEAD without the marker line of the template (it is not an sdlc init script, and a bind never replaces it), and a bundle of a lower version than the bound one unless --allow-downgrade is given. A commit the hooks reject leaves the repository as it was. It changes no PATH, no shim in <home>/bin and no terminal.',
    'The bind also commits scripts/init.sh, the sourceable form of the init script (`. scripts/init.sh` puts sdlc on the PATH of the terminal that sources it), executable and a byte copy of scripts/init-sh-template.sh of the bundle, and links the directories remembered by `sdlc skill install` again to the bound bundle. A scripts/init.sh at HEAD without the marker line of the template is never replaced: the bind is refused, changing nothing. See the section "Installation" of README.md.',
    'The sdlc notice SDLC-NOTICE.md names the files sdlc writes into the repository and the permission in the LICENSE of sdlc to copy, run and redistribute them; using sdlc itself still needs permission. The bind never creates, changes or removes the repository\'s own LICENSE, NOTICE or README, and refuses, changing nothing, a SDLC-NOTICE.md at HEAD without the marker line of the template. It also refuses when a Git ignore rule (.gitignore, .git/info/exclude or core.excludesFile) or the export-ignore attribute hides the file. In a bound repository the pre-commit hook refuses a commit whose tree lacks or changes the notice, and every other `sdlc` command that works on the repository stops when it is missing or changed, also after .sdlc/binding.json is removed. `sdlc bind --checkout` writes it too, except in the sdlc repository itself, and `sdlc unbind` leaves it.',
    '`sdlc bind --checkout [<directory>]` binds the repository to a local sdlc checkout instead: .sdlc/binding.json gets the sdlc member {"kind": "checkout", "directory": "<directory as given>"}, with the repositoryId of the binding it replaces (the id of the identity the repository has without one), and one commit on main or master changes that file only. <directory> is relative to the main checkout of the repository, starts with ~/ or is absolute, and must be a built sdlc checkout. Without <directory>, which only the sdlc repository may use, the repository is bound to its own main checkout. The command also approves the checkout for this repository on this machine, in <home>/checkout-approvals.json: a checkout binding runs only when approved, and where the binding in the working tree already names the checkout, the command only approves it, on any branch, and changes no file of the repository. With --no-commit the binding is written and approved but not committed. With <directory> it prints one warning on standard error. When the binding is written, the refusals of a commit are those above: a branch other than main or master, a detached HEAD and uncommitted changes to .sdlc/binding.json; --no-commit is refused for none of them. `sdlc bind <id>` returns the repository to a fixed version and prints one line that says that records the checkout wrote may not validate with it.',
    'No `sdlc use` is needed after a bind: a bound repository runs what its binding names, and `sdlc use` does not affect it.',
  ],
  options: [
    { name: 'allow-downgrade', type: 'boolean', default: false, description: 'Bind a bundle of a lower version than the one the repository is bound to.' },
    { name: 'checkout', type: 'string', placeholder: 'directory', description: 'Bind to the sdlc checkout in <directory>, as --checkout [<directory>]: without one, the sdlc repository binds to itself.' },
    { name: 'no-commit', type: 'boolean', default: false, description: 'With --checkout: write the binding in the working tree and make no commit.' },
  ],
  examples: [
    'sdlc bind 0.16.0-0123456789ab',
    'sdlc bind 0.15.0-0123456789ab --allow-downgrade',
    'sdlc bind --checkout ../sdlc',
    'sdlc bind --checkout',
  ],
  exitStatuses: [
    { code: 0, description: 'The repository was bound (one commit, or a written file with --no-commit), was already bound to that bundle with a current init script, or the checkout its binding names was approved.' },
    { code: 1, description: 'The id is missing, malformed or not installed, the checkout directory is missing, is not an sdlc checkout or has no build, a refusal listed above applies, or an option or argument is not recognized.' },
  ],
};

/** `sdlc bind --checkout`: the binding and the approval, then the warning that a named checkout always gets. */
async function bindToCheckout(directory: string, commit: boolean): Promise<number> {
  const asGiven = directory === '' ? undefined : directory;
  const result = await bindCheckout(process.cwd(), { checkoutDirectory: asGiven, commit });
  await relinkRememberedSkillsTo(join(result.directory, SKILL_FILE));
  if (asGiven !== undefined) {
    console.error(`sdlc: warning: this repository runs the checkout ${result.directory}: its behavior changes whenever that checkout changes; the checkout may write records that an installed version cannot read later; machines without that checkout, such as CI, cannot run sdlc here; return to a fixed version with \`sdlc bind <id>\`.`);
    if (isAbsolute(asGiven)) console.error('sdlc: warning: the binding names an absolute directory, so it works on this machine only.');
  }
  console.log(result.status === 'committed'
    ? `bound this repository to the sdlc checkout ${result.directory} in commit ${result.commit}`
    : result.status === 'written'
      ? `bound this repository to the sdlc checkout ${result.directory} in the working tree; nothing was committed`
      : `approved the sdlc checkout ${result.directory} for this repository; no file of the repository changed`);
  return 0;
}

export default function createBindCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bind',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false, 'boolean-negation': false }),
    handler: async (argv) => {
      if (Array.isArray(argv.allowDowngrade)) throw new DiscoveryError('Duplicate --allow-downgrade option.');
      const ids = (argv._ ?? []).slice(1).map(String);
      if (Array.isArray(argv.checkout)) throw new DiscoveryError('Duplicate --checkout option.');
      if (Array.isArray(argv.noCommit)) throw new DiscoveryError('Duplicate --no-commit option.');
      if (argv.checkout !== undefined) {
        if (ids.length !== 0 || argv.allowDowngrade === true) throw new DiscoveryError(renderUsage(HELP));
        return bindToCheckout(String(argv.checkout), argv.noCommit !== true);
      }
      if (ids.length !== 1 || ids[0] === '' || argv.noCommit === true) throw new DiscoveryError(renderUsage(HELP));
      const result = await bindRepository(process.cwd(), ids[0]!, { allowDowngrade: argv.allowDowngrade === true });
      await relinkRememberedSkills(result.id);
      if (result.replacedCheckout === true) console.error(`sdlc: warning: records that the checkout wrote may not validate with the bound version ${result.version}.`);
      console.log(result.status === 'committed'
        ? `bound this repository to sdlc ${result.version} (bundle ${result.id}) in commit ${result.commit}`
        : `this repository is already bound to sdlc ${result.version} (bundle ${result.id}); nothing to commit`);
      return 0;
    },
  };
}
