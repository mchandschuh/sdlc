/**
 * Tests of WI-0249: the agent guard reads `$(...)` inside a single-quoted word as data, as the shell does,
 * and still analyses a `$(...)` the shell runs and a single-quoted command line handed to a shell. Each test
 * decides command texts with the guard's exported `decide` (through runGuard) for every role in ROLES, in a
 * repository built by fixtureRepository; no shell runs the commands.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixtureRepository, guardPath, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

/**
 * The decision of every role for each command: `allowed` ones must have status 0, `blocked` ones status 2 with
 * the push rule's reason, so a block by another rule does not pass.
 */
async function decisionsFor(allowed: readonly string[], blocked: readonly string[]): Promise<{ readonly decisions: string[]; readonly expected: string[] }> {
  const guardModulePath = guardPath;
  const { ROLES } = await import(guardModulePath) as { ROLES: readonly string[] };
  const { main } = await fixtureRepository();
  const decisions: string[] = [];
  const expected: string[] = [];
  for (const role of ROLES) {
    for (const command of allowed) {
      decisions.push(`${role}: ${command}: ${(await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main })).status}`);
      expected.push(`${role}: ${command}: 0`);
    }
    for (const command of blocked) {
      const result = await runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
      decisions.push(`${role}: ${command}: ${result.status} ${result.stderr.includes('pushing is never allowed')}`);
      expected.push(`${role}: ${command}: 2 true`);
    }
  }
  return { decisions, expected };
}

describe('WI-0249 the agent guard reads $(...) inside single quotes as data', () => {
  // SDLC-TEST-CASE: WI-0249-10000000_TC-REQUEST-COMMANDS
  it('WI-0249-10000000_TC-REQUEST-COMMANDS allows the request\'s single-quoted $(...) and blocks its double-quoted and unquoted ones for every role', async () => {
    const { decisions, expected } = await decisionsFor(['echo \'$(git push)\''], ['echo "$(git push)"', 'echo $(git push)']);
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0249-10000000_TC-QUOTE-STATE-ROWS
  it('WI-0249-10000000_TC-QUOTE-STATE-ROWS tracks single quotes, double quotes, backslashes and substitutions as the shell does, for every role', async () => {
    const { decisions, expected } = await decisionsFor(
      ['echo \'"$(git push)"\''],
      ['echo "a\'b $(git push) c\'d"', 'echo \\\' "$(git push)" \\\'', 'echo "$(echo "it\'s")" && echo $(git push)'],
    );
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0249-10000000_TC-SHELL-COMMAND-LINES
  it('WI-0249-10000000_TC-SHELL-COMMAND-LINES still analyses a single-quoted command line handed to sh -c, bash -c and eval, for every role', async () => {
    const { decisions, expected } = await decisionsFor([], ['sh -c \'echo $(git push)\'', 'bash -c \'echo $(git push)\'', 'eval \'echo $(git push)\'']);
    expect(decisions).toEqual(expected);
  });

  // SDLC-TEST-CASE: WI-0249-10000000_TC-QUOTE-FORM-ROWS
  it('WI-0249-10000000_TC-QUOTE-FORM-ROWS reads $\'...\' words and a quote inside a command substitution as the shell does, for every role', async () => {
    const { decisions, expected } = await decisionsFor(
      ['echo $\'$(git push)\''],
      [
        'echo $\'\\\'\' $(git push) $\'\\\'\'',
        'echo $\'a\\\'b\' "$(git push)" $\'c\'',
        'echo "$(echo "it\'s")" && echo $(git push) \'x\'',
        'echo "`echo "it\'s"`" && echo "$(git push)" \'x\'',
        'echo $$\'\\\' "$(git push)" \'\\\'',
        'echo a # it\'s\necho "$(git push)" # don\'t',
      ],
    );
    expect(decisions).toEqual(expected);
  });
});
