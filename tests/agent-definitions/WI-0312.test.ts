/**
 * Tests of WI-0312: the agent guard treats `sdlc question ask`, `answer`, `resolve` and `withdraw` as commands that
 * change repository state. Every guard role may ask, resolve and withdraw; only the dispatcher answers. The shared
 * helpers come from tests/support/agent-definitions.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixtureRepository, guardPath, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

const NAMED_ROLES = [
  'read-only',
  'dispatcher',
  'strategy-reviewer',
  'planner',
  'implementer',
  'reviewer',
  'scope-request-reviewer',
  'integrator',
  'rebaser',
  'steward',
  'stability-improver',
  'request-acceptor',
];
const ACTION = '\'Continue={"kind":"continue"}\'';
const ANSWER_COMMANDS = [
  'sdlc question answer --question HQ-0001 --option A --via dispatcher --text t',
  'node ./bin/cli.js question answer --question HQ-0001 --option A',
  'sdlc question show --question HQ-0001 && sdlc question answer --question HQ-0001 --option A',
];
const READ_ONLY_ROLES = ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer', 'stability-improver', 'request-acceptor'];

async function guardRoles(): Promise<readonly string[]> {
  const guard = (await import(guardPath)) as { readonly ROLES: readonly string[] };
  return guard.ROLES;
}

describe('WI-0312 agent guard', () => {
  // SDLC-TEST-CASE: WI-0312-10000000_TC-ASK-RESOLVE-WITHDRAW
  it('WI-0312-10000000_TC-ASK-RESOLVE-WITHDRAW lets every guard role run sdlc question ask, resolve and withdraw', async () => {
    const { main } = await fixtureRepository();
    const roles = await guardRoles();
    for (const role of NAMED_ROLES) expect(roles, `ROLES holds ${role}`).toContain(role);
    for (const role of roles) {
      for (const launcher of ['sdlc', 'node ./bin/cli.js']) {
        for (const command of [
          `${launcher} question ask --agent ${role} --stage implement --work-item WI-0001 --title t --text x --option ${ACTION}`,
          `${launcher} question resolve --question HQ-0001 --by ${role} --outcome o`,
          `${launcher} question withdraw --question HQ-0001 --by ${role} --reason r`,
        ]) {
          const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
          expect(result.status, `${role}: ${command}: ${result.stderr}`).toBe(0);
        }
      }
    }
  });

  // SDLC-TEST-CASE: WI-0312-10000000_TC-ANSWER-DISPATCHER-ONLY
  it('WI-0312-10000000_TC-ANSWER-DISPATCHER-ONLY lets only the dispatcher run sdlc question answer', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const command of ANSWER_COMMANDS.slice(0, 2)) {
      const result = await bash('dispatcher', command);
      expect(result.status, `dispatcher: ${command}: ${result.stderr}`).toBe(0);
    }
    const others = (await guardRoles()).filter((role) => role !== 'dispatcher');
    for (const role of ['planner', 'implementer', 'reviewer', 'integrator', 'steward']) expect(others).toContain(role);
    for (const role of others) {
      for (const command of ANSWER_COMMANDS) {
        const result = await bash(role, command);
        expect(result.status, `${role}: ${command}`).toBe(2);
        expect(result.stderr, `${role}: ${command}`).toContain('question answer');
        expect(result.stderr, `${role}: ${command}`).toContain('dispatcher');
      }
    }
  });

  // SDLC-TEST-CASE: WI-0312-10000000_TC-OTHER-RULES-KEPT
  it('WI-0312-10000000_TC-OTHER-RULES-KEPT keeps the read commands allowed and lets a question command lift no other block', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const role of await guardRoles()) {
      for (const command of ['sdlc question list --json', 'sdlc question show --question HQ-0001']) {
        const result = await bash(role, command);
        expect(result.status, `${role}: ${command}: ${result.stderr}`).toBe(0);
      }
    }
    const withdraw = 'sdlc work-item withdraw --work-item WI-0001';
    for (const role of READ_ONLY_ROLES) {
      const alone = await bash(role, withdraw);
      expect(alone.status, `${role}: ${withdraw}`).toBe(2);
      const combined = await bash(role, `sdlc question ask --agent a --stage s --title t --text x --option ${ACTION} && ${withdraw}`);
      expect(combined.status, `${role}: question ask && withdraw`).toBe(2);
      expect(combined.stderr, `${role}: question ask && withdraw`).toBe(alone.stderr);
    }
    const afterAnswer = await bash('dispatcher', `sdlc question answer --question HQ-0001 --option A && ${withdraw}`);
    expect(afterAnswer.status, 'dispatcher: question answer && withdraw').toBe(2);
  });
});
