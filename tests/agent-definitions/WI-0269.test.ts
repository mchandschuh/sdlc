/**
 * Tests of WI-0269: the agent guard treats `work-item reconsider` as a command that changes repository state.
 * The shared helpers come from tests/support/agent-definitions.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixtureRepository, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

describe('WI-0269 agent guard', () => {
  // SDLC-TEST-CASE: WI-0269-10000000_TC-GUARD
  it('WI-0269-10000000_TC-GUARD keeps the guard\'s read-only roles from reconsidering a decision, and allows work-item list --stale-decisions', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const command of [
        'sdlc work-item reconsider --work-item WI-0001',
        'node ./bin/cli.js work-item reconsider --work-item WI-0001 --reason r',
      ]) {
        expect((await bash(role, command)).status, `${role}: ${command}`).toBe(2);
      }
      expect((await bash(role, 'sdlc work-item list --stale-decisions')).status, `${role}: sdlc work-item list --stale-decisions`).toBe(0);
    }
  });
});
