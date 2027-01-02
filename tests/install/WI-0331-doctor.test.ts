import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAgainstSchema } from '../../src/core/work-item-validation.js';
import { ORIGIN_URL, bundleCliOf, cleanupWorlds, createInstallation, environment, run, sdlc, type Installation, type RunResult } from '../support/installer.js';

// Tests of WI-0331 `sdlc doctor`: the `launch` and `skill:<dir>` lines, the `warn` form, and `--json`. Every run uses the temporary
// HOME and sdlc home of a world and one remembered skill directory in that world; the checks read nothing outside it.

const CHECKS_SCHEMA = 'sdlc-cli-checks/v1/sdlc-cli-checks.schema.json';
const NINE = ['binding', 'init', 'source', 'bundle', 'hooks', 'agents', 'registry', 'PATH', 'node'];

let inst: Installation;
let skillDirectory: string;

beforeAll(async () => {
  inst = await createInstallation('1.0.0', { origin: ORIGIN_URL });
  skillDirectory = join(inst.world.parent, 'doctor-skills', 'sdlc');
}, 600_000);

afterAll(cleanupWorlds, 120_000);

beforeEach(async () => {
  await rm(join(inst.world.home, '.claude'), { recursive: true, force: true });
  await rm(join(inst.world.parent, 'doctor-skills'), { recursive: true, force: true });
  await rm(join(inst.world.parent, 'doctor-checkout'), { recursive: true, force: true });
  const installed = await sdlc(inst, ['skill', 'install', '--dir', skillDirectory]);
  expect(installed.code, installed.stderr).toBe(0);
});

type Change = 'healthy' | 'no-sdlc-on-path' | 'stale' | 'checkout-link';

/** Put the world into one state. A state differs from the healthy one by one change only. */
async function apply(change: Change): Promise<void> {
  if (change === 'stale') {
    const checkout = join(inst.world.parent, 'doctor-checkout');
    await mkdir(checkout, { recursive: true });
    await writeFile(join(checkout, 'SKILL.md'), 'a skill of a source checkout\n');
    await rm(join(skillDirectory, 'SKILL.md'));
    await symlink(join(checkout, 'SKILL.md'), join(skillDirectory, 'SKILL.md'));
  }
  if (change === 'checkout-link') {
    const checkout = join(inst.world.parent, 'doctor-checkout');
    await mkdir(join(checkout, '.claude', 'scripts'), { recursive: true });
    await mkdir(join(checkout, '.claude', 'agents'), { recursive: true });
    await writeFile(join(checkout, '.claude', 'scripts', 'sdlc-orchestrator-lib.mjs'), '// an sdlc source checkout\n');
    await mkdir(join(inst.world.home, '.claude'), { recursive: true });
    await symlink(join(checkout, '.claude', 'agents'), join(inst.world.home, '.claude', 'agents'), 'dir');
  }
}

const doctor = (change: Change, args: readonly string[] = []): Promise<RunResult> => {
  if (change === 'no-sdlc-on-path') return run(process.execPath, [join(inst.sdlcHome, inst.id, 'bin', 'cli.js'), 'doctor', ...args], inst.consumer, environment(inst.world, { PATH: inst.world.path }));
  return bundleCliOf(inst, ['doctor', ...args]);
};

interface Line { readonly name: string; readonly status: 'ok' | 'warn' | 'fail'; readonly rest: string }

/** `<name>: <message>` for ok, `<name>: warn: <message>; fix: <fix>` and `<name>: <message>; fix: <fix>` for the others. */
function parse(text: string): Line[] {
  return text.trimEnd().split('\n').map((line) => {
    // The name of a skill line holds a colon (`skill:<dir>`), so the name ends at the first colon that a space follows.
    const name = line.slice(0, line.indexOf(': '));
    const rest = line.slice(name.length + 2);
    if (rest.startsWith('warn: ')) return { name, status: 'warn', rest: rest.slice(6) };
    return rest.startsWith('ok (') ? { name, status: 'ok', rest: rest.slice(4, -1) } : { name, status: 'fail', rest };
  });
}

const STATES: Array<[Change, number]> = [['healthy', 0], ['no-sdlc-on-path', 1], ['stale', 0], ['checkout-link', 0]];

describe('WI-0331 sdlc doctor', { timeout: 300_000 }, () => {
  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCTOR-LINES
  it('WI-0331-10000000_TC-DOCTOR-LINES doctor keeps its nine lines, adds launch and skill lines, and fails only on fail lines', async () => {
    const skillName = `skill:${skillDirectory}`;
    const healthy = await doctor('healthy');
    expect(healthy.code, healthy.stdout + healthy.stderr).toBe(0);
    const base = parse(healthy.stdout);
    expect(base.map((line) => line.name)).toEqual([...NINE, 'launch', 'notice', skillName]);
    expect(base.map((line) => line.status)).toEqual(Array(12).fill('ok'));

    for (const [change, code] of STATES.slice(1)) {
      await apply(change);
      const result = await doctor(change);
      expect(result.code, `${change}\n${result.stdout}${result.stderr}`).toBe(code);
      const lines = parse(result.stdout);
      expect(lines.map((line) => line.name)).toEqual(base.map((line) => line.name));
      const changed = lines.filter((line, index) => line.status !== base[index]!.status);
      expect(changed.map((line) => line.name), change).toEqual([{ 'no-sdlc-on-path': 'PATH', stale: skillName, 'checkout-link': 'launch' }[change as 'no-sdlc-on-path' | 'stale' | 'checkout-link']]);
      const line = changed[0]!;
      if (change === 'no-sdlc-on-path') {
        expect(line.status).toBe('fail');
        expect(line.rest).toContain('. scripts/init.sh');
        expect(line.rest).toContain('node scripts/init.mjs --persist --yes');
      } else if (change === 'stale') {
        expect(line.status).toBe('warn');
        expect(result.stdout).toContain(`${skillName}: warn: ${skillDirectory}/SKILL.md links into `);
        expect(line.rest).toContain(`; fix: sdlc skill install --dir ${skillDirectory}`);
      } else {
        expect(line.status).toBe('warn');
        expect(result.stdout).toContain('launch: warn: ');
        expect(line.rest).toContain(join(inst.world.parent, 'doctor-checkout'));
        expect(line.rest).toContain('sdlc migrate');
      }
      await beforeEachState();
    }
  });

  // SDLC-TEST-CASE: WI-0331-10000000_TC-DOCTOR-JSON
  it('WI-0331-10000000_TC-DOCTOR-JSON doctor --json matches the human lines and validates against the shared checks schema', async () => {
    for (const [change, code] of STATES) {
      await apply(change);
      const human = await doctor(change);
      const json = await doctor(change, ['--json']);
      expect([human.code, json.code], change).toEqual([code, code]);
      const document = JSON.parse(json.stdout) as { checks: Array<{ name: string; status: string; message: string; fix: string | null }> };
      expect(await validateAgainstSchema(CHECKS_SCHEMA, document), change).toEqual([]);
      const lines = parse(human.stdout);
      expect(document.checks.map((check) => check.name), change).toEqual(lines.map((line) => line.name));
      expect(document.checks.map((check) => check.status), change).toEqual(lines.map((line) => line.status));
      for (const [index, check] of document.checks.entries()) {
        expect(check.fix === null, `${change} ${check.name}`).toBe(check.status === 'ok');
        const line = lines[index]!;
        expect(line.rest, `${change} ${check.name}`).toBe(check.status === 'ok' ? check.message : `${check.message}; fix: ${check.fix}`);
      }
      await beforeEachState();
    }
    const entry = { name: 'PATH', status: 'ok', message: 'fine', fix: null };
    expect(await validateAgainstSchema(CHECKS_SCHEMA, { checks: [entry] })).toEqual([]);
    expect((await validateAgainstSchema(CHECKS_SCHEMA, { checks: [entry], extra: true })).length).toBeGreaterThan(0);
    expect((await validateAgainstSchema(CHECKS_SCHEMA, { checks: [{ ...entry, status: 'error' }] })).length).toBeGreaterThan(0);
  });
});

/** Back to the healthy state between two changes. */
async function beforeEachState(): Promise<void> {
  await rm(join(inst.world.home, '.claude'), { recursive: true, force: true });
  await rm(join(inst.world.parent, 'doctor-checkout'), { recursive: true, force: true });
  await rm(join(skillDirectory, 'SKILL.md'), { force: true });
  const installed = await sdlc(inst, ['skill', 'install', '--dir', skillDirectory]);
  expect(installed.code, installed.stderr).toBe(0);
}
