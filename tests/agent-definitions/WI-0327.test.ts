/**
 * Tests of WI-0327: the agent guard refuses the implementer's, reviewer's and integrator's direct starts of a configured
 * test runner or gate command outside `STATE gate-run`, the three definitions send runs of named test files through it,
 * and SKILL.md section 7 describes the `testRunners` key and the rule. Every guard input names a temporary fixture
 * repository as its working directory and carries neither `session_id` nor `hook_event_name`, so no test reads this
 * repository's orchestrator state and nothing is logged. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentBody, cleanupTemporaryDirectories, definitionSection, fixtureRepository, flat, guardPath, markdownSection, repositoryRoot,
  sectionBullets, trackTemporaryDirectory,
} from '../support/agent-definitions.js';

const TIMEOUT = 60_000;
const FORM = 'STATE gate-run --work-item <ID> --agent <role> --command "<command>"';
const STATE = 'node "$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/sdlc-orchestrator-state.mjs"';
const ROLES = ['implementer', 'reviewer', 'integrator'] as const;
const YARN = { gates: ['yarn typecheck', 'yarn build', 'yarn test'], testRunners: ['vitest'] };

afterEach(cleanupTemporaryDirectories);

interface Guard {
  decide(role: string, input: unknown, agent?: string): string | undefined;
}

async function guard(): Promise<Guard> {
  return await import(guardPath) as Guard;
}

interface Fixture {
  readonly main: string;
  readonly worktree: string;
}

/** A fixture repository whose recorded orchestrator configuration is `configuration`; without one, none is recorded. */
async function repository(configuration?: Record<string, unknown>): Promise<Fixture> {
  const fixture = await fixtureRepository();
  if (configuration !== undefined) {
    await mkdir(join(fixture.main, '.git', 'sdlc-orchestrator'), { recursive: true });
    await writeFile(join(fixture.main, '.git', 'sdlc-orchestrator', 'config.json'), `${JSON.stringify(configuration, null, 2)}\n`);
  }
  return fixture;
}

/** The guard's reason for one Bash call of the role's own agent, or undefined when it allows the call. */
async function bash(role: string, command: string, cwd: string): Promise<string | undefined> {
  return (await guard()).decide(role, { tool_name: 'Bash', tool_input: { command }, cwd });
}

/** The commands of `commands` that the role is not refused with the gate-run form. */
async function notRefused(role: string, commands: readonly string[], cwd: string): Promise<string[]> {
  const found: string[] = [];
  for (const command of commands) if (!(await bash(role, command, cwd))?.includes(FORM)) found.push(command);
  return found;
}

/** The commands of `commands` that the role is refused, each with its reason. */
async function refused(role: string, commands: readonly string[], cwd: string): Promise<string[]> {
  const found: string[] = [];
  for (const command of commands) {
    const reason = await bash(role, command, cwd);
    if (reason !== undefined) found.push(`${command} :: ${reason}`);
  }
  return found;
}

function throughGateRun(role: string, command: string): string {
  return `${STATE} gate-run --work-item WI-0001 --agent sdlc-${role} --command "${command}"`;
}

describe('the guard refuses direct test-runner and gate starts (WI-0327)', { timeout: TIMEOUT }, () => {
  // SDLC-TEST-CASE: WI-0327-10000000_TC-GUARD-REFUSES
  it('WI-0327-10000000_TC-GUARD-REFUSES refuses the implementer, reviewer and integrator a direct gate or runner start with the gate-run form in the reason', async () => {
    const { main, worktree } = await repository(YARN);
    const commands = ['yarn test', 'yarn build', 'yarn vitest run tests/a.test.ts'];
    for (const role of ['implementer', 'reviewer'] as const) {
      expect(await notRefused(role, commands, worktree), `${role} in the context worktree`).toEqual([]);
    }
    for (const [place, cwd] of [['the context worktree', worktree], ['the main checkout', main]] as const) {
      expect(await notRefused('integrator', commands, cwd), `integrator in ${place}`).toEqual([]);
    }
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-GUARD-THROUGH-GATE-RUN
  it('WI-0327-10000000_TC-GUARD-THROUGH-GATE-RUN allows the same commands as the --command value of gate-run and refuses a direct start beside a gate-run', async () => {
    const { worktree } = await repository(YARN);
    const commands = ['yarn test', 'yarn build', 'yarn vitest run tests/a.test.ts', `yarn test --reporter=json --outputFile=${join(worktree, '.claude', '.scratch', 'WI-0001', 'run.json')}`];
    for (const role of ROLES) {
      expect(await refused(role, commands.map((command) => throughGateRun(role, command)), worktree), `${role} through gate-run`).toEqual([]);
    }
    expect(await notRefused('implementer', [`${throughGateRun('implementer', 'yarn build')} && yarn test`], worktree), 'a direct start on the same line').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-GUARD-LAUNCHERS
  it('WI-0327-10000000_TC-GUARD-LAUNCHERS refuses every way of starting the runner the request lists, for the full suite and named test files', async () => {
    const { worktree } = await repository(YARN);
    expect(await notRefused('implementer', [
      'yarn test tests/a.test.ts',
      'yarn -s vitest run tests/a.test.ts',
      'npx vitest run tests/a.test.ts',
      'node_modules/.bin/vitest run tests/a.test.ts',
      './node_modules/.bin/vitest',
      'timeout 900 yarn test',
      'time npx vitest run tests/a.test.ts',
      '(yarn vitest run tests/a.test.ts)',
      'bash -c \'yarn vitest run tests/a.test.ts\'',
      'yarn vitest run tests/a.test.ts > out.txt 2>&1 &',
    ], worktree)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-GUARD-SHELL-FORMS
  it('WI-0327-10000000_TC-GUARD-SHELL-FORMS refuses a runner started after a shell keyword, with launcher options, or in a nested shell string or substitution', async () => {
    const { worktree } = await repository(YARN);
    const notes = join(worktree, '.claude', '.scratch', 'WI-0001', 'notes.md');
    const data = `cat > ${notes} <<'EOF'\nhello\nEOF\n`;
    const apostrophe = `cat > ${notes} <<'EOF'\ndon't\nEOF\n`;
    expect(await notRefused('implementer', [
      'if yarn test; then echo passed; fi',
      'for file in tests/a.test.ts; do yarn vitest run "$file"; done',
      '! npx vitest run',
      '{ yarn test; }',
      'yarn -s test',
      'yarn run build',
      'yarn run vitest',
      'yarn exec vitest run',
      'yarn --cwd packages/a vitest run',
      'npx --yes vitest@2.1.8 run',
      'npx -c \'vitest run tests/a.test.ts\'',
      '/usr/local/bin/yarn test',
      'CI=1 yarn test',
      'env -u SDLC_CONFIG CI=1 yarn test',
      'nice -n 10 yarn test',
      'nohup yarn test &',
      'timeout -s KILL 900 yarn test',
      'timeout --signal=KILL -k 5 --preserve-status 900 yarn test',
      'command yarn test',
      'echo "$(yarn vitest run tests/a.test.ts)"',
      'echo "$(cd tests && (npx vitest run))"',
      'result=$(echo "$(yarn test)")',
      'sh -c \'timeout 60 yarn test\'',
      'eval yarn test',
      'timeout 900 \\\n  yarn test',
      'yarn vitest run tests/a.test.ts | tail -5',
      'cd tests\nyarn vitest run a.test.ts',
      'bash <<\'EOF\'\nyarn test\nEOF',
      // A redirection written against the last word of the gate or runner, or before the program.
      'yarn test>out.txt 2>&1',
      'yarn build>log',
      'node_modules/.bin/vitest>out.txt',
      '2>&1 yarn test',
      'echo "$(yarn test>out.txt)"',
      'bash -c \'yarn test>out.txt\'',
      // What the shell runs on a line that also holds a heredoc.
      'sh <<EOF\nyarn test\nEOF',
      'bash <<\'EOF\'\n# don\'t stop\nyarn test\nEOF',
      'bash <<EOF\necho \'$(yarn test)\'\nEOF',
      'cat <<EOF\nit\'s $(yarn test)\nEOF',
      'cat <<\'EOF\' | bash\nyarn test\nEOF',
      `${data}yarn test`,
      `${data}echo "$(yarn test)"`,
      `${data}echo $(yarn test)`,
      `${apostrophe}echo "$(yarn test)"`,
      `${apostrophe}echo done; (yarn test)`,
      'echo "$(cat <<EOF\nfoo\nEOF)" && yarn test',
      'echo "$(cat <<EOF\nfoo\nEOF)" && yarn test\ncat <<EOF\nx\nEOF',
      'echo \'<<EOF\'; yarn test',
      'echo $((1<<2)); yarn test',
    ], worktree)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-GUARD-ANY-DIRECTORY
  it('WI-0327-10000000_TC-GUARD-ANY-DIRECTORY refuses a run in a scratch tree or a temporary directory', async () => {
    const { worktree } = await repository(YARN);
    const tree = join(worktree, '.claude', '.scratch', 'WI-0001', 'tree');
    await mkdir(tree, { recursive: true });
    const elsewhere = trackTemporaryDirectory(await mkdtemp(join(tmpdir(), 'sdlc-wi0327-elsewhere-')));
    expect(await notRefused('implementer', [`cd ${tree} && yarn vitest run tests/a.test.ts`, `cd ${elsewhere} && npx vitest run a.test.ts`], worktree)).toEqual([]);
    expect(await notRefused('implementer', ['yarn vitest run tests/a.test.ts'], tree), 'the scratch tree as the hook working directory').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-GUARD-CONFIGURED-RUNNERS
  it('WI-0327-10000000_TC-GUARD-CONFIGURED-RUNNERS takes the runners and gates from the configuration and has none built in', async () => {
    const configured = await repository({ gates: ['make check'], testRunners: ['pytest'] });
    expect(await notRefused('implementer', ['make check', 'pytest tests/test_a.py', 'timeout 60 pytest -k a'], configured.worktree)).toEqual([]);
    expect(await refused('implementer', ['yarn test', 'npx vitest run a.test.ts'], configured.worktree)).toEqual([]);

    const unconfigured = await repository();
    expect(await refused('implementer', ['yarn test', 'npx vitest run a.test.ts'], unconfigured.worktree), 'the defaults name no gate and no runner').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-TEXT-ONLY
  it('WI-0327-10000000_TC-TEXT-ONLY allows a command that only names a runner as text', async () => {
    const { worktree } = await repository(YARN);
    const notes = join(worktree, '.claude', '.scratch', 'WI-0001', 'notes.md');
    expect(await refused('implementer', [
      'grep -rn "yarn vitest" tests',
      'rg \'npx vitest\' .claude',
      'echo yarn test',
      'git commit -m "run yarn test through gate-run"',
      `cat > ${notes} <<'EOF'\nyarn vitest run tests/a.test.ts\nEOF`,
      'git commit -F - <<\'EOF\'\nx\nyarn test\nEOF',
    ], worktree)).toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-TEXT-FORMS
  it('WI-0327-10000000_TC-TEXT-FORMS allows comments, escaped substitutions, lookups and other commands that only name a runner or a gate', async () => {
    const { worktree } = await repository(YARN);
    const data = `cat > ${join(worktree, '.claude', '.scratch', 'WI-0001', 'notes.md')} <<'EOF'\nhello\nEOF\n`;
    expect(await refused('implementer', [
      'echo done # then (yarn test); yarn build',
      '# don\'t run the gate here (yarn test)\necho done',
      'git commit -m "the \\`yarn vitest run\\` rule"',
      'echo "\\$(yarn test)"',
      'command -v vitest',
      'which vitest',
      'ls node_modules/.bin/vitest',
      'yarn why vitest',
      'yarn install --frozen-lockfile',
      'yarn test:other',
      // On a line that holds `<<`, single-quoted text and `${...}` are read as on any other line.
      `${data}grep -n '\`yarn test\`' SKILL.md`,
      `${data}grep -n '$(yarn test)' SKILL.md`,
      `${data}git commit -m 'run \`yarn test\` through gate-run'`,
      `${data}echo 'use \`yarn build\`'`,
      `${data}echo \${n} yarn test`,
      `${data}ls \${ROOT}/node_modules/.bin/vitest`,
      'grep -rn \'<<\\|`yarn test`\' tests',
      'echo $((1<<2)); grep -n \'`vitest`\' SKILL.md',
      // A quoted redirection character belongs to its word.
      'yarn \'test>log\'',
    ], worktree)).toEqual([]);

    const split = await repository({ gates: ['cd web && make check'], testRunners: [] });
    expect(await refused('implementer', ['cd web', 'make check'], split.worktree), 'a gate of several simple commands contributes no prefix').toEqual([]);
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-OTHER-ROLES
  it('WI-0327-10000000_TC-OTHER-ROLES refuses nothing for the other roles or for a call of another agent', async () => {
    const { worktree } = await repository(YARN);
    const commands = ['yarn test', 'npx vitest run tests/a.test.ts'];
    for (const role of ['dispatcher', 'planner', 'strategy-reviewer', 'scope-request-reviewer', 'read-only', 'steward', 'stability-improver', 'request-acceptor', 'rebaser']) {
      expect(await refused(role, commands, worktree), role).toEqual([]);
    }
    const { decide } = await guard();
    for (const command of commands) {
      const input = { tool_name: 'Bash', tool_input: { command }, cwd: worktree, agent_type: 'general-purpose' };
      expect(decide('implementer', input, 'sdlc-implementer'), `another agent: ${command}`).toBeUndefined();
    }
  });
});

describe('SKILL.md and the definitions name the rule (WI-0327)', () => {
  // SDLC-TEST-CASE: WI-0327-10000000_TC-SKILL
  it('WI-0327-10000000_TC-SKILL lists testRunners as a team policy key and states the guard rule', async () => {
    const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
    const start = skill.indexOf('\n### Orchestrator configuration\n');
    const end = skill.indexOf('\n### ', start + 1);
    const bullets = skill.slice(start, end < 0 ? undefined : end).split(/\n- /u).map(flat);
    const policy = bullets.find((bullet) => bullet.includes('holds the team policy keys only')) ?? '';
    expect(policy, 'the list of team policy keys').toContain('`testRunners`');
    const rule = bullets.find((bullet) => bullet.startsWith('`testRunners`')) ?? '';
    expect(rule, 'the passage that describes the key').toMatch(
      /the agent guard refuses an implementer's, reviewer's or integrator's Bash call that starts a listed runner or a configured gate command outside `STATE gate-run`/u,
    );
  });

  // SDLC-TEST-CASE: WI-0327-10000000_TC-DEFINITIONS
  it('WI-0327-10000000_TC-DEFINITIONS has the three definitions send named-file runs through gate-run and the integrator rebuild through it', async () => {
    const statement = /Runs of named test files[^.]*go through `STATE gate-run` too/u;
    const implementer = sectionBullets(definitionSection(await agentBody('sdlc-implementer.md'), 'Gates and commits'));
    expect(implementer.find((bullet) => bullet.startsWith('Every run of a gate')), 'the implementer\'s gate-run bullet').toMatch(statement);
    const trace = markdownSection(await agentBody('sdlc-reviewer.md'), '## Trace gate');
    expect(trace.slice(trace.indexOf(' 1. '), trace.indexOf(' 2. ')), 'the reviewer\'s step 1').toMatch(statement);
    const integrator = await agentBody('sdlc-integrator.md');
    const gate = markdownSection(integrator, '### Gate (in the work item');
    expect(gate.slice(0, gate.indexOf('A branch the branch refresher')), 'the integrator\'s gate-run passage').toMatch(statement);
    expect(markdownSection(integrator, '### Merge'), 'the integrator\'s rebuild').toContain(
      'rebuild it also when you skip the suite run below. Run that build through `STATE gate-run --work-item <ID> --agent sdlc-integrator --command "yarn build"` in the main checkout.',
    );
  });
});
