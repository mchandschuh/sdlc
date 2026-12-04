import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { DEFAULT_KEEP, pruneBundles } from '../../../core/bundle-prune.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'bundle prune',
  summary: 'List, and with --yes remove, the installed bundles that nothing needs.',
  description: [
    'Lists every bundle installed in <home>, where <home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc, with the action a prune takes and the reason. Without --yes nothing is written: no bundle is removed and no file or directory of the home is created or changed.',
    'A bundle is kept when <home>/current.json names it (reason current) or when the .sdlc/binding.json committed at the HEAD of the main checkout, at the HEAD of any linked worktree, or at the tip of the primary branch (master, otherwise main) of a repository registered in ~/.sdlc/registry.json names it (reason referenced). Of the other bundles the newest --keep are kept (reason newest-unreferenced), by the modification time of the bundle directory, ties by id, and the rest are removed (reason unreferenced).',
    'With --yes the bundles to remove are removed, each by one rename into <home>/.staging followed by a deletion, and the references of each are read again right before its removal, so a bundle that a repository came to reference meanwhile is kept and reported as referenced. When the references cannot be determined (--keep is not a non-negative integer, the registry or current.json is not valid, or a committed binding is not valid) the command exits 1 with one line on standard error and removes nothing.',
  ],
  options: [
    { name: 'yes', type: 'boolean', default: false, description: 'Remove the bundles marked remove; without it nothing is removed.' },
    { name: 'keep', type: 'string', placeholder: 'n', description: `How many of the newest unreferenced bundles to keep, a non-negative integer. Defaults to ${DEFAULT_KEEP} when not given.` },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-bundle-prune/v1 JSON response.' },
  ],
  examples: [
    'sdlc bundle prune',
    'sdlc bundle prune --yes --keep 1',
    'sdlc bundle prune --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The bundles were listed, or removed with --yes.' },
    { code: 1, description: 'The references cannot be determined, a removal failed, an option is given twice, or an option or argument is not recognized.' },
  ],
};

export default function createBundlePruneCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'bundle prune',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).parserConfiguration({ 'parse-numbers': false }),
    handler: async (argv) => {
      for (const name of ['yes', 'keep', 'json']) if (Array.isArray(argv[name])) throw new DiscoveryError(`Duplicate --${name} option.`);
      let keep: number | undefined;
      if (argv.keep !== undefined) {
        if (typeof argv.keep !== 'string' || !/^[0-9]+$/u.test(argv.keep) || !Number.isSafeInteger(Number(argv.keep))) {
          throw new DiscoveryError(`--keep must be a non-negative integer: ${JSON.stringify(String(argv.keep))}`);
        }
        keep = Number(argv.keep);
      }
      const result = await pruneBundles({ yes: argv.yes === true, ...(keep !== undefined ? { keep } : {}) });
      if (argv.json === true) console.log(JSON.stringify(result, null, 2));
      else if (result.bundles.length === 0) console.log(`No bundles installed in ${result.home}.`);
      else for (const bundle of result.bundles) console.log(`${bundle.action} ${bundle.id} ${bundle.reason}`);
      return 0;
    },
  };
}
