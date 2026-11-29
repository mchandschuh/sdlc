import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions } from '../../help.js';
import { formatStagedTestCaseMarkers, stagedTestCaseMarkers } from '../../../core/staged-test-case-markers.js';
import { repositoryStartingDirectory } from '../../../core/repository-selection.js';
import { correlatedTestCaseMarkerReport, formatCorrelationFindings } from '../../../core/test-case-correlation.js';

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'hook precommit testCase',
  summary: 'Check staged test-case trace markers against their test-strategy definitions.',
  description: [
    'Reads the staged index, never the working tree: lists the test-case markers the staged changes add, modify, and delete, and correlates them, and any staged implementation-task status transitions, with the staged test-strategy tasks. Read-only. The pre-commit hook runs it when a task record or a marker line is staged.',
  ],
  options: [
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-cli-hook-precommit-test-case JSON report.' },
  ],
  examples: [
    'sdlc hook precommit testCase',
    'sdlc hook precommit testCase --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The staged markers have no findings.' },
    { code: 1, description: 'The staged markers or status transitions have findings.' },
    { code: 2, description: 'An option or argument is not recognized.' },
  ],
};

/**
 * `sdlc hook precommit testCase`: list the test-case trace markers added, modified, and deleted by the
 * staged index, correlate them and any staged implementation-task status transitions with the staged
 * test-strategy tasks, and exit 1 when there are findings. Read-only. The pre-commit hook dispatch runs it
 * when a task record or a marker line is staged.
 */
export default function createHookPrecommitTestCaseCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'hook precommit testCase',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      const report = await correlatedTestCaseMarkerReport(await stagedTestCaseMarkers(repositoryStartingDirectory()));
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
