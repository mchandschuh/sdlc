import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { branchBehindLine } from '../../../core/branch-behind.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { validateWorkItem, type WorkItemValidationReport } from '../../../core/work-item-validation.js';

function printReport(report: WorkItemValidationReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Task validation: ${report.valid ? 'passed' : 'failed'}`);
  for (const object of report.objects) {
    console.log(`  ${object.valid ? 'PASS' : 'FAIL'} ${object.objectType} ${object.path}`);
    for (const finding of object.findings) console.error(`Finding: ${finding}`);
  }
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'task validate',
  summary: 'Validate one canonical task record, its selected payload, and its references.',
  description: ['Validates the task envelope and its intent and result against the selected task schema and checks its references; without --json, every finding is printed on stderr.',
    'When an sdlc checkout (not an installed bundle) reports findings in a working tree whose branch does not contain the tip of the primary branch, one more line on standard error says that the branch is behind it and names the fix: git rebase <primary>, or git merge <primary> on a <ID>-planning branch.'],
  options: [
    { name: 'task', type: 'string', placeholder: 'task-identifier', description: 'Canonical task identifier, for example WI-0001-10000000.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-work-item-validation/v2 JSON report.' },
  ],
  examples: [
    'sdlc task validate --task WI-0001-10000000',
    'sdlc task validate --task WI-0001-10000000 --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The task is valid.' },
    {
      code: 1,
      description: 'The task is invalid or not found, --task is missing, malformed, or given twice, or an option or argument is not recognized.',
    },
  ],
};

export default function createTaskValidateCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'task validate',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.task)) throw new DiscoveryError('Duplicate --task option.');
      if (typeof argv.task !== 'string' || argv.task.length === 0) throw new DiscoveryError(renderUsage(HELP));
      if (!/^[A-Z]{1,10}-[0-9]+-[0-9]{8}$/u.test(argv.task)) throw new DiscoveryError(`Invalid task identifier: ${argv.task}`);
      const workItemId = argv.task.slice(0, argv.task.lastIndexOf('-'));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      const report = await validateWorkItem(context.repositoryRoot, workItemId, argv.task, context.schemaRegistryRoot);
      printReport(report, argv.json === true);
      if (report.findings.length > 0 || report.objects.some((object) => object.findings.length > 0)) {
        const behind = await branchBehindLine(context.repositoryRoot);
        if (behind !== undefined) console.error(behind);
      }
      return report.valid ? 0 : 1;
    },
  };
}