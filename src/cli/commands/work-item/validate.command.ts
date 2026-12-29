import type { CommandHelp, SdlcCommandContext, SdlcCommandModule } from '../../command-types.js';
import { registerDocumentedOptions, renderUsage } from '../../help.js';
import { branchBehindLine } from '../../../core/branch-behind.js';
import { DiscoveryError } from '../../../core/discovery.js';
import { resolveCommandContext } from '../../../core/operative-root.js';
import { validateWorkItem, type WorkItemValidationReport } from '../../../core/work-item-validation.js';
import { registeredRepositories } from '../../../core/repository-registry.js';

function printReport(report: WorkItemValidationReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Work item validation for ${report.workItemId}: ${report.valid ? 'passed' : 'failed'}`);
  console.log(`  Objects: ${report.validObjectCount}/${report.objectCount} valid`);
  for (const object of report.objects) {
    console.log(`  ${object.valid ? 'PASS' : 'FAIL'} ${object.objectType} ${object.path}`);
    for (const finding of object.findings) console.error(`Finding: ${finding}`);
  }
}

export const HELP: CommandHelp = {
  kind: 'command',
  path: 'work-item validate',
  summary: 'Validate one complete work item, its task records, references, and dependencies.',
  description: [
    'Validates work-item.json and every task record of the work item against their schemas, resolves their references, and checks the work-item dependsOn graph; without --json, every finding is printed on stderr. A request-only work item cannot be validated.',
    'When an sdlc checkout (not an installed bundle) reports findings in a working tree whose branch does not contain the tip of the primary branch, one more line on standard error says that the branch is behind it and names the fix: git rebase <primary>, or git merge <primary> on a <ID>-planning branch.',
  ],
  options: [
    { name: 'work-item', type: 'string', placeholder: 'work-item', description: 'Work-item ID.', required: true },
    { name: 'repository-root', type: 'string', placeholder: 'path', description: 'Use an explicit repository root instead of the current directory.' },
    { name: 'json', type: 'boolean', default: false, description: 'Emit the sdlc-work-item-validation/v2 JSON report.' },
  ],
  examples: [
    'sdlc work-item validate --work-item WI-0001',
    'sdlc work-item validate --work-item WI-0001 --repository-root /path/to/repository --json',
  ],
  exitStatuses: [
    { code: 0, description: 'The work item is valid.' },
    {
      code: 1,
      description: 'The work item is invalid, request-only, or not found, --work-item is missing or given twice, or an option or argument is not recognized.',
    },
  ],
};

export default function createWorkItemValidateCommand(_context: SdlcCommandContext): SdlcCommandModule {
  return {
    command: 'work-item validate',
    describe: HELP.summary,
    help: HELP,
    builder: (argv) => registerDocumentedOptions(argv, HELP.options),
    handler: async (argv) => {
      if (Array.isArray(argv.workItem)) throw new DiscoveryError('Duplicate --work-item option.');
      if (typeof argv.workItem !== 'string' || argv.workItem.length === 0) throw new DiscoveryError(renderUsage(HELP));
      const context = await resolveCommandContext(typeof argv.repositoryRoot === 'string' ? argv.repositoryRoot : undefined);
      // The repository registry (the configuration's map while the registry file does not exist) lets validation read dependencies on other repositories' work items.
      const report = await validateWorkItem(context.repositoryRoot, argv.workItem, undefined, context.schemaRegistryRoot, { repositories: await registeredRepositories(context.config?.repositories) });
      printReport(report, argv.json === true);
      if (report.findings.length > 0 || report.objects.some((object) => object.findings.length > 0)) {
        const behind = await branchBehindLine(context.repositoryRoot);
        if (behind !== undefined) console.error(behind);
      }
      return report.valid ? 0 : 1;
    },
  };
}