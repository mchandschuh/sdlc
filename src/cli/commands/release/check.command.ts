import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { checkRelease, formatReleaseCheck, releaseReady } from '../../../core/release-check.js';
import { registeredRepositories } from '../../../core/repository-registry.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'release check',
  summary: 'Compute the next release version from master and check the release gates R1 to R4.',
  description: [
    'Reads only: it creates no commit or tag and changes no file, ref or index entry. For the master tip it takes as baseline the highest annotated SemVer tag (X.Y.Z) reachable from it, as completed set every work item whose work-item.json is complete at the tip and was not complete at the baseline, and as version the baseline raised by the highest versionSuggestion.impact of that set (major, minor or revision). Without a baseline it refuses.',
    'The gates: R1, the checkout is on master, HEAD is its tip and no tracked file has an uncommitted change; R2, the completed set has an impact; R3, `sdlc work-item validate` passes for every work item of the set that has an impact; R4, no tag of the version\'s name exists and the version is above every SemVer tag of the repository, reachable or not. The baseline, the version, the completed set and every gate outcome are printed.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-release-check/v1 JSON response.' },
  ],
  examples: [
    'sdlc release check',
    'sdlc release check --json',
  ],
  exitStatuses: [
    { code: 0, description: 'Every release gate passed.' },
    {
      code: 1,
      description: 'A release gate failed, there is no release baseline, the repository has no master branch, a work-item.json at the master tip is not a JSON object, or an option or argument is not recognized.',
    },
  ],
};

export default function createReleaseCheckCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'release check',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const context = await resolveCommandContext();
      const report = await checkRelease({
        repositoryRoot: context.repositoryRoot,
        schemaRegistryRoot: context.schemaRegistryRoot,
        repositories: await registeredRepositories(context.config?.repositories),
      });
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else console.log(formatReleaseCheck(report).join('\n'));
      return releaseReady(report) ? 0 : 1;
    },
  };
}
