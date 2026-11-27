import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { formatStagedTestCaseMarkers, stagedTestCaseMarkers } from '../../../core/staged-test-case-markers.js';

/**
 * `sdlc hook precommit testCase`: list the test-case trace markers added, modified, and deleted by the
 * staged index. Read-only and not wired into the Git hook dispatch.
 */
export default function createHookPrecommitTestCaseCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook precommit testCase',
    describe: 'List staged test-case trace marker changes',
    builder: (argv) => argv
      .usage('Usage: sdlc hook precommit testCase [--json]')
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      const report = await stagedTestCaseMarkers(process.cwd());
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else for (const line of formatStagedTestCaseMarkers(report)) console.log(line);
      return 0;
    },
    parseFailureExitCode: 2,
  };
}
