import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Tests of compare-timings.mjs of the skill .claude/skills/unit-test-performance.

const script = resolve('.claude/skills/unit-test-performance/compare-timings.mjs');
let directory: string;

beforeAll(() => { directory = mkdtempSync(join(tmpdir(), 'sdlc-timings-')); });
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

/** A vitest JSON report in which each file took the given milliseconds. */
function report(name: string, times: Record<string, number>): string {
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify({ testResults: Object.entries(times).map(([file, ms]) => ({ name: `/worktree/tests/${file}`, startTime: 1000, endTime: 1000 + ms })) }));
  return path;
}

describe('compare-timings.mjs', () => {
  it('reports a file that jumped and a slow new file, and not a run that is slower as a whole', () => {
    const reference = join(directory, 'reference.tsv');
    const before = { 'a.test.ts': 2000, 'b.test.ts': 4000, 'c.test.ts': 3000, 'small.test.ts': 10 };
    expect(run(report('before.json', before), '--reference', reference, '--update').status).toBe(0);

    const slowMachine = run(report('slow.json', { 'a.test.ts': 4100, 'b.test.ts': 8000, 'c.test.ts': 6500, 'small.test.ts': 900, 'quick-new.test.ts': 2000 }), '--reference', reference);
    expect(slowMachine.status, slowMachine.stdout + slowMachine.stderr).toBe(0);

    const jumped = run(report('jump.json', { 'a.test.ts': 2000, 'b.test.ts': 9000, 'c.test.ts': 3000, 'new.test.ts': 6000 }), '--reference', reference);
    expect(jumped.status).toBe(1);
    expect(jumped.stdout).toMatch(/^SLOWER {2}9\.0s, expected 4\.0s .*tests\/b\.test\.ts$/mu);
    expect(jumped.stdout).toMatch(/^NEW .*tests\/new\.test\.ts$/mu);
    expect(jumped.stdout).not.toContain('a.test.ts');
  });

  it('documents every option it accepts and refuses others', () => {
    const accepted = /const OPTIONS = new Set\(\[([^\]]+)\]\)/u.exec(readFileSync(script, 'utf8'))![1]!.split(',').map((option) => option.trim().slice(1, -1));
    const help = run('--help');
    expect(help.status).toBe(0);
    for (const option of accepted) expect(help.stdout, option).toMatch(new RegExp(`^ {2}${option}\\b.* [A-Z].{20}`, 'mu'));
    expect(help.stdout.split('\n').every((line) => line.length <= 120)).toBe(true);
    for (const args of [[], ['--other'], ['missing.json']]) expect(run(...args).status, args.join(' ')).toBe(2);
  });
});
