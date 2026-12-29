import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../help.js';
import { BUNDLE_MANIFEST } from '../../core/bundle-install.js';
import { checkoutState } from '../../core/checkout-binding.js';
import { DiscoveryError } from '../../core/discovery.js';

/** WI-0367: the schema of `sdlc version --json`. scripts/sdlc-shim.mjs answers with the same one without running that sdlc. */
export const VERSION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-version/v2';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'version',
  summary: 'Show which sdlc runs: the bound bundle or checkout, its version and what chose it.',
  synopsis: '[--json]',
  description: [
    'Through the shim, `sdlc version` names the sdlc that the shim would run for the working directory (or for the repository a leading `sdlc --repository <name>` selects) without running it, after the checks it makes before every run. For a bundle it prints `sdlc <version> (bundle <id>, source <source>)`; for a local checkout, `sdlc <version> (checkout <directory>, commit <commit>, working tree clean, source pin)`, with `uncommitted changes` in place of `working tree clean` when the checkout has any.',
    'The sources are `pin` (a .sdlc/binding.json), `env` (SDLC_BUNDLE), `current` (<home>/current.json, with a warning) and `direct`: run without the shim, as `node bin/cli.js version`, the command reports the bundle or checkout whose code runs.',
    'With --json it prints one object of the schema cli-version/v2 (https://schemas.handschuh.dev/sdlc/cli-version/v2): for a bundle `schema`, `kind: "bundle"`, `id`, `version` and `source`; for a checkout `schema`, `kind: "checkout"`, `directory`, `version`, `commit`, `dirty` and `source`. `sdlc --version` prints the version number alone.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-version/v2 JSON document.' },
  ],
  examples: ['sdlc version', 'sdlc version --json'],
  exitStatuses: [
    { code: 0, description: 'The sdlc that runs was named.' },
    { code: 1, description: 'No sdlc can run for the directory (the line on standard error says why), or an option or argument is not recognized.' },
  ],
};

/** The document and the text line of the sdlc whose code runs: the bundle this file is in, or the checkout it belongs to. */
async function runningSdlc(): Promise<{ readonly document: Record<string, unknown>; readonly line: string }> {
  const root = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
  const source = 'direct';
  const manifest = await readFile(join(root, BUNDLE_MANIFEST), 'utf8').catch(() => undefined);
  if (manifest !== undefined) {
    const { id, version } = JSON.parse(manifest) as { id: string; version: string };
    return { document: { schema: VERSION_SCHEMA, kind: 'bundle', id, version, source }, line: `sdlc ${version} (bundle ${id}, source ${source})` };
  }
  const { version, commit, dirty } = checkoutState(root);
  return {
    document: { schema: VERSION_SCHEMA, kind: 'checkout', directory: root, version, commit, dirty, source },
    line: `sdlc ${version} (checkout ${root}, commit ${commit.slice(0, 12)}, ${dirty ? 'uncommitted changes' : 'working tree clean'}, source ${source})`,
  };
}

export default function createVersionCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'version',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options).strict(false).strictOptions().parserConfiguration({ 'parse-numbers': false }),
    handler: async (argv) => {
      if (Array.isArray(argv.json)) throw new DiscoveryError('Duplicate --json option.');
      if ((argv._ ?? []).length > 1) throw new DiscoveryError(renderUsage(HELP));
      const running = await runningSdlc();
      console.log(argv.json === true ? JSON.stringify(running.document) : running.line);
      return 0;
    },
  };
}
