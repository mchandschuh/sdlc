/**
 * Tests of WI-0325 about the implementer, reviewer and integrator definitions: each names `STATE gate-wait` as the way to wait
 * for a `STATE gate-run` call that was moved to the background. The shared helpers come from tests/support/agent-definitions.ts.
 */
import { describe, expect, it } from 'vitest';
import { agentBody, flat } from '../support/agent-definitions.js';

const DEFINITIONS = [
  ['sdlc-implementer.md', 'sdlc-implementer'],
  ['sdlc-reviewer.md', 'sdlc-reviewer'],
  ['sdlc-integrator.md', 'sdlc-integrator'],
] as const;

describe('the definitions that name STATE gate-wait (WI-0325)', () => {
  // SDLC-TEST-CASE: WI-0325-10000000_TC-DEFINITIONS
  it('WI-0325-10000000_TC-DEFINITIONS has the implementer, reviewer and integrator name STATE gate-wait for a gate run moved to the background', async () => {
    for (const [file, name] of DEFINITIONS) {
      const body = flat(await agentBody(file));
      expect(body, `${name}: the definition was read`).not.toBe('');
      const sentences = body.split(/(?<=\.) /u).filter((sentence) => sentence.includes('STATE gate-wait'));
      expect(sentences, `${name}: exactly one sentence names STATE gate-wait`).toHaveLength(1);
      const sentence = sentences[0] ?? '';
      expect(sentence, `${name}: the command with its own agent name`).toContain(`\`STATE gate-wait --work-item <ID> --agent ${name}\``);
      expect(sentence, `${name}: it is for a STATE gate-run call moved to the background`).toMatch(/`STATE gate-run` call to the background/u);
      expect(sentence, `${name}: call it again on exit status 4`).toMatch(/exits with status 4[^.]*call it again\.$/u);
      for (const [, other] of DEFINITIONS) {
        if (other !== name) expect(sentence, `${name}: names no other agent`).not.toContain(`--agent ${other}`);
      }
    }
  });
});
