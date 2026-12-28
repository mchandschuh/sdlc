/** WI-0384: the definitions, SKILL.md and the help describe dependencies on other repositories' work items. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentBody, definitionSection, markdownSection, repositoryRoot } from '../support/agent-definitions.js';
import { removeTemporaryDirectories, runMain, temporaryDirectory } from '../support/repository-registry.js';

const TIMEOUT = 60_000;
const GLOBAL_FORM = 'sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>';

afterEach(removeTemporaryDirectories);

/** The numbered step of a definition section that starts with `<number>. `, on one line. */
function step(section: string, number: number): string {
  return section.split('\n').find((line) => line.startsWith(`${number}. `)) ?? '';
}

async function help(command: string): Promise<string> {
  const directory = await temporaryDirectory('sdlc-wi0384-help-');
  const run = await runMain(['work-item', ...command.split(' '), '--help'], directory, directory);
  expect(run.code, command).toBe(0);
  return run.stdout.replace(/\s+/gu, ' ');
}

describe('the descriptions of dependencies on other repositories (WI-0384)', () => {
  // SDLC-TEST-CASE: WI-0384-10000000_TC-DEFINITIONS
  it('WI-0384-10000000_TC-DEFINITIONS the planner and the strategy reviewer treat a foreign dependency as a declared one', async () => {
    const planner = await agentBody('sdlc-planner.md');
    const dependencies = step(definitionSection(planner, '3. Plan'), 2);
    expect(dependencies).toMatch(/The request's `dependsOn` may hold global references to work items of other repositories; confirm, extend or correct them as you do bare entries, and copy a global reference you keep to work-item\.json unchanged/u);
    expect(dependencies).toMatch(/`--on` takes its global reference/u);
    expect(dependencies).toMatch(/`<repository-id>` is the percent-encoded normalized origin of that repository and, for a repository without a remote, the `repositoryId` of its `\.sdlc\/binding\.json`/u);
    expect(dependencies).toMatch(/withdrawn, rejected or abandoned is not waited for: leave it out and give the reason[^.]*, or flag this item when the request still needs it/u);
    const defects = definitionSection(planner, 'sdlc defects and missing features');
    expect(defects).toMatch(/A dependency on another repository's work item is declared in `dependsOn`[^.]*and not only written as prose/u);
    const check = step(definitionSection(await agentBody('sdlc-strategy-reviewer.md'), 'Checklist (give one result per item)'), 10);
    expect(check).toMatch(/bare identifiers[^)]*global references/u);
  });

  // SDLC-TEST-CASE: WI-0384-10000000_TC-DOCUMENTATION
  it('WI-0384-10000000_TC-DOCUMENTATION SKILL.md and the help describe the forms, the holds and the display', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const intake = markdownSection(skill, '### 3.1 ');
    expect(intake).not.toContain('A global reference or a work item of another repository is not accepted');
    for (const part of [
      GLOBAL_FORM, '<name>/<WI>', 'What is stored is the global reference', 'without a remote the `repositoryId` of its committed `.sdlc/binding.json`',
      '`sdlc bind <id>`', 'Each refusal is one line', 'not planned', 'missing', 'repository unavailable', '`needs-user`', 'withdrawn or rejected', 'cycle',
      '`wait-planning --on` takes a global work-item reference', '<repository>/<WI>', '`Depends on:`', 'https://schemas.handschuh.dev/sdlc/work-item-request/v3',
      'declared in `dependsOn` and not only written as prose',
    ]) expect(intake.replace(/\s+/gu, ' '), part).toContain(part);
    expect(markdownSection(skill, '## 5. ')).toContain('repositoryId');

    const created = await help('new');
    expect(created).toContain('not only written as prose');
    for (const text of [created, await help('new edit')]) {
      expect(text).toContain('global work-item reference');
      expect(text).toContain('<name>/<WI>');
    }
    for (const command of ['list', 'summary', 'next']) expect(await help(command), command).toContain('<repository>/<WI>');
    expect(await help('dispatch')).toContain('other repository');
  }, TIMEOUT);
});
