import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { formatStagedTestCaseMarkers, stagedTestCaseMarkers } from '../../../core/staged-test-case-markers.js';
import { correlatedTestCaseMarkerReport, formatCorrelationFindings } from '../../../core/test-case-correlation.js';

/**
 * `sdlc hook precommit testCase`: list the test-case trace markers added, modified, and deleted by the
 * staged index and correlate them with the staged test-strategy tasks. Exits 1 when there are findings.
 * Read-only and not wired into the Git hook dispatch.
 */
export default function createHookPrecommitTestCaseCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook precommit testCase',
    describe: 'Check staged test-case trace markers against their test-strategy definitions',
    builder: (argv) => argv
      .usage('Usage: sdlc hook precommit testCase [--json]')
      .option('json', { type: 'boolean', default: false, describe: 'Emit JSON output' }),
    handler: async (argv) => {
      const report = await correlatedTestCaseMarkerReport(await stagedTestCaseMarkers(process.cwd()));
      if (argv.json === true) console.log(JSON.stringify(report, null, 2));
      else {
        const entries = formatStagedTestCaseMarkers(report);
        const findings = formatCorrelationFindings(report.findings);
        const lines = findings.length === 0 ? entries : [...(entries[0] === 'No staged test-case marker changes.' ? [] : entries), ...findings];
        for (const line of lines) console.log(line);
      }
      return report.valid ? 0 : 1;
    },
    parseFailureExitCode: 2,
  };
}
