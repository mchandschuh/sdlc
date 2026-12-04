import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../command-types.js';
import { registerDocumentedOptions } from '../help.js';
import { DiscoveryError } from '../../core/discovery.js';
import { uninstall } from '../../core/uninstall.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'uninstall',
  summary: 'Remove the PATH link into the sdlc home, the shim hook blocks and the registry, and with --purge the bundles.',
  description: [
    'Removes what sdlc put on the machine and nothing else: each sdlc entry in a directory of PATH that is a symbolic link whose target lies inside <home> (<home> is $SDLC_HOME when that is set and not empty, otherwise ~/.sdlc), the managed hook blocks that call the shim <home>/bin/sdlc.mjs from the pre-commit, pre-push, post-merge and post-checkout hooks of every repository registered in ~/.sdlc/registry.json (the lines of the block only; a hook file left with nothing but its #!/bin/sh line is removed), and the registry file. With --purge it also removes every installed bundle of <home>.',
    'It never touches a regular file or a link elsewhere at a PATH location, a hook line outside a shim block, a managed block that does not call the shim (such as the dispatching blocks of the sdlc repository), a committed .sdlc/binding.json or any other file of a repository. It does not remove <home>/bin, current.json, sources, a shell startup file or the legacy layout. A registry that cannot be read ends the command before anything is removed.',
  ],
  options: [
    { name: 'purge', type: 'boolean', default: false, description: 'Also remove every installed bundle of the home.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the cli-uninstall/v1 JSON response.' },
  ],
  examples: [
    'sdlc uninstall',
    'sdlc uninstall --purge',
    'sdlc uninstall --json',
  ],
  exitStatuses: [
    { code: 0, description: 'What was found was removed, or nothing was found.' },
    { code: 1, description: 'The registry cannot be read, a removal failed, an option is given twice, or an option or argument is not recognized.' },
  ],
};

export default function createUninstallCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'uninstall',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      for (const name of ['purge', 'json']) if (Array.isArray(argv[name])) throw new DiscoveryError(`Duplicate --${name} option.`);
      const result = await uninstall({ purge: argv.purge === true });
      if (argv.json === true) {
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      const lines = [
        ...result.pathLinks.map((path) => `removed link ${path}`),
        ...result.hooks.map((hook) => (hook.result === 'file-removed' ? `removed hook ${hook.path}` : `removed shim block from ${hook.path}`)),
        ...result.registry.map((path) => `removed registry ${path}`),
        ...result.bundles.map((id) => `removed bundle ${id}`),
      ];
      if (lines.length === 0) console.log('nothing to remove');
      else for (const line of lines) console.log(line);
      return 0;
    },
  };
}
