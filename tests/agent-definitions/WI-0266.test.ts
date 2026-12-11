/**
 * Tests of WI-0266: the agent guard treats `work-item accept` and `work-item reject` as commands that change
 * repository state. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemporaryDirectories, fixtureRepository, runGuard } from '../support/agent-definitions.js';

afterEach(cleanupTemporaryDirectories);

describe('WI-0266 agent guard', () => {
  // SDLC-TEST-CASE: WI-0266-10000000_TC-GUARD
  it('WI-0266-10000000_TC-GUARD keeps the guard\'s read-only roles from accepting or rejecting a request', async () => {
    const { main } = await fixtureRepository();
    const bash = (role: string, command: string) => runGuard(role, { tool_name: 'Bash', tool_input: { command }, cwd: main });
    for (const role of ['read-only', 'dispatcher', 'strategy-reviewer', 'scope-request-reviewer']) {
      for (const command of [
        'sdlc work-item accept --work-item WI-0001 --reason r',
        'node ./bin/cli.js work-item accept --work-item WI-0001 --reason r',
        'sdlc work-item reject --work-item WI-0001 --reason r',
        'node ./bin/cli.js work-item reject --work-item WI-0001 --reason r',
      ]) {
        expect((await bash(role, command)).status, `${role}: ${command}`).toBe(2);
      }
      expect((await bash(role, 'sdlc work-item list')).status, `${role}: sdlc work-item list`).toBe(0);
    }
  });
});
