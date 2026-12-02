import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, '..');

/** The invocation the schema gate replaced; the control that reproduces the duplicate identifier. */
const PREVIOUS_INVOCATION = "schema-validate --root schemas $(find schemas -type f -name '*.schema.json' -print | sort)";
const DUPLICATE_IDENTIFIER = 'Duplicate local schema identifier';

const NAME_SCHEMA = 'schemas/fixture-name.schema.json';
const RECORD_SCHEMA = 'schemas/fixture-record.schema.json';
const NON_CONFORMING_SCHEMA = 'schemas/fixture-undescribed.schema.json';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

/** A validator environment with the fixture HOME and without the user's sdlc configuration. */
function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const environment = { ...process.env, HOME: home };
  delete environment.SDLC_CONFIG;
  return environment;
}

/** The text of a Markdown section, from its heading line to the next heading of the same level. */
function section(markdown: string, heading: string): string {
  const lines = markdown.split('\n');
  const start = lines.indexOf(heading);
  if (start < 0) throw new Error(`Missing section heading: ${heading}`);
  const level = heading.split(' ')[0]!;
  const end = lines.findIndex((line, index) => index > start && line.startsWith(`${level} `));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/** The shell commands of a section's fenced code blocks that invoke schema-validate, continuation lines joined. */
function schemaValidateCommands(text: string): string[] {
  const commands: string[] = [];
  for (const block of text.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gmu)) {
    const joined = block[1]!.replace(/\\\n\s*/gu, '');
    for (const line of joined.split('\n')) if (/\bschema-validate\b/u.test(line)) commands.push(line.trim().replace(/\s+/gu, ' '));
  }
  return commands;
}

async function documentedCommands(): Promise<{ skill: string[]; readme: string[] }> {
  const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  return {
    skill: schemaValidateCommands(section(skill, '## 8. Validation and review')),
    readme: schemaValidateCommands(section(readme, '## Schema validation')),
  };
}

/** The single schema gate command documented in SKILL.md section 8. */
async function documentedGate(): Promise<string> {
  const { skill } = await documentedCommands();
  expect(skill).toHaveLength(1);
  return skill[0]!;
}

function schemaFile(document: Record<string, unknown>): string {
  return `${JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...document }, null, 2)}\n`;
}

const NAME = schemaFile({
  $id: 'https://schemas.example.invalid/wi-0071/name/v1',
  title: 'Fixture name',
  description: 'A short lowercase name used by the schema gate fixture.',
  type: 'string',
  pattern: '^[a-z]+$',
  examples: ['alpha'],
});

const RECORD = schemaFile({
  $id: 'https://schemas.example.invalid/wi-0071/record/v1',
  title: 'Fixture record',
  description: 'A record that names one fixture name, referenced by its $id.',
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: {
      description: 'The fixture name of the record.',
      $ref: 'https://schemas.example.invalid/wi-0071/name/v1',
      examples: ['alpha'],
    },
  },
  examples: [{ name: 'alpha' }],
});

const UNDESCRIBED = schemaFile({
  $id: 'https://schemas.example.invalid/wi-0071/undescribed/v1',
  title: 'Fixture record with an undescribed property',
  description: 'A record whose label property has examples but no description.',
  type: 'object',
  additionalProperties: false,
  required: ['label'],
  properties: {
    label: {
      type: 'string',
      examples: ['first'],
    },
  },
  examples: [{ label: 'first' }],
});

/**
 * FIX-GATE-SCHEMAS: conforming fixture schemas under <root>/schemas, a second copy under <root>/copy/schemas, and a
 * fake HOME whose .schema-validate/config.json registers the copy.
 */
async function gateFixture(): Promise<{ root: string; home: string }> {
  const root = await temporaryDirectory('sdlc-wi-0071-gate-');
  await mkdir(join(root, 'schemas'));
  await writeFile(join(root, NAME_SCHEMA), NAME);
  await writeFile(join(root, RECORD_SCHEMA), RECORD);
  await mkdir(join(root, 'copy'));
  await cp(join(root, 'schemas'), join(root, 'copy', 'schemas'), { recursive: true });
  const home = join(root, 'home');
  await mkdir(join(home, '.schema-validate'), { recursive: true });
  await writeFile(join(home, '.schema-validate', 'config.json'), `${JSON.stringify({ schemaRegistry: { directories: [join(root, 'copy', 'schemas')] } }, null, 2)}\n`);
  return { root, home };
}

interface Run {
  readonly exitCode: number;
  readonly output: string;
}

/**
 * A temporary directory holding a `schema-validate` launcher of the package's own bin/schema-validate.js, which the
 * shell runs find first on PATH, so the gate runs the validator the package carries instead of one installed elsewhere.
 */
async function validatorLauncherDirectory(): Promise<string> {
  const directory = await temporaryDirectory('sdlc-wi-0071-launcher-');
  const launcher = join(directory, 'schema-validate');
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${join(repositoryRoot, 'bin', 'schema-validate.js')}" "$@"\n`);
  await chmod(launcher, 0o755);
  return directory;
}

/** Run a shell command line through bash in the fixture root with the fixture HOME. */
async function runShell(command: string, root: string, home: string): Promise<Run> {
  const environment = isolatedEnvironment(home);
  environment.PATH = `${await validatorLauncherDirectory()}${delimiter}${environment.PATH ?? ''}`;
  try {
    const { stdout, stderr } = await execFileAsync('bash', ['-c', command], { cwd: root, env: environment, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return { exitCode: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: typeof failure.code === 'number' ? failure.code : 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

function linesStarting(output: string, prefix: string): string[] {
  return output.split('\n').filter((line) => line.startsWith(prefix));
}

describe('WI-0071 home-independent schema gate', { timeout: 120_000 }, () => {
  // SDLC-TEST-CASE: WI-0071-10000000_TC-DOCUMENTED-INVOCATION
  it('WI-0071-10000000_TC-DOCUMENTED-INVOCATION documents the same single schema gate in SKILL.md section 8 and README.md', async () => {
    const { skill, readme } = await documentedCommands();
    expect(skill).toHaveLength(1);
    expect(readme).toHaveLength(1);
    expect(readme[0]).toBe(skill[0]);
    expect(skill[0]).toContain('schema-validate --root schemas');
    expect(skill[0]).toContain("$(find schemas -type f -name '*.schema.json' -print | sort)");
  });

  // SDLC-TEST-CASE: WI-0071-10000000_TC-HOME-REGISTRY-IGNORED
  it('WI-0071-10000000_TC-HOME-REGISTRY-IGNORED passes where the previous invocation loads the home registry as duplicates', async () => {
    const gate = await documentedGate();
    const { root, home } = await gateFixture();

    const documented = await runShell(gate, root, home);
    expect(documented.output).not.toContain(DUPLICATE_IDENTIFIER);
    expect(linesStarting(documented.output, 'FAIL')).toEqual([]);
    expect(linesStarting(documented.output, 'PASS').sort()).toEqual([`PASS ${NAME_SCHEMA}`, `PASS ${RECORD_SCHEMA}`]);
    expect(documented.exitCode).toBe(0);

    const previous = await runShell(PREVIOUS_INVOCATION, root, home);
    expect(previous.output).toContain(DUPLICATE_IDENTIFIER);
    expect(previous.exitCode).not.toBe(0);
  });

  // SDLC-TEST-CASE: WI-0071-10000000_TC-REGRESSION-DETECTED
  it('WI-0071-10000000_TC-REGRESSION-DETECTED fails and names a schema whose property has no description', async () => {
    const gate = await documentedGate();
    const { root, home } = await gateFixture();
    await writeFile(join(root, NON_CONFORMING_SCHEMA), UNDESCRIBED);

    const run = await runShell(gate, root, home);
    expect(run.exitCode).not.toBe(0);
    expect(linesStarting(run.output, 'FAIL')).toEqual([`FAIL ${NON_CONFORMING_SCHEMA}`]);
    const lines = run.output.split('\n');
    const failIndex = lines.indexOf(`FAIL ${NON_CONFORMING_SCHEMA}`);
    const findings = lines.slice(failIndex + 1).filter((line, index, rest) => rest.slice(0, index + 1).every((entry) => entry.startsWith('  ')));
    expect(findings.some((line) => line.includes('[FIELD_MISSING_DESCRIPTION]') && line.includes('$.properties.label.description'))).toBe(true);
    expect(linesStarting(run.output, 'PASS').sort()).toEqual([`PASS ${NAME_SCHEMA}`, `PASS ${RECORD_SCHEMA}`]);
  });
});
