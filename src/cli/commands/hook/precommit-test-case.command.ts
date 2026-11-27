import type { SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { formatStagedTestCaseMarkers, stagedTestCaseMarkers } from '../../../core/staged-test-case-markers.js';
import { correlatedTestCaseMarkerReport, formatCorrelationFindings } from '../../../core/test-case-correlation.js';

/**
 * `sdlc hook precommit testCase`: list the test-case trace markers added, modified, and deleted by the
 * staged index, correlate them and any staged implementation-task status transitions with the staged
 * test-strategy tasks, and exit 1 when there are findings. Read-only. The pre-commit hook dispatch runs it
 * when a task record or a marker line is staged.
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
