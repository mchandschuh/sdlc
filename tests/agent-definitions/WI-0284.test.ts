import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, createLaunchRepository, installBundle, temporaryDirectory, temporarySdlcHome, type InstalledBundle } from '../support/launch-bundle.js';

// WI-0284 (TC-SNIPPETS): every command expression of the agent definitions of an installed bundle runs from the installed,
// read-only bundle after the source it was built from is renamed away, with a temporary HOME that has no `.claude/agents`.

const TIME_LIMIT_MS = 180_000;
/** A Git command every role is refused. */
const REFUSED_COMMAND = ['git', 'push', 'origin', 'master'].join(' ');

afterAll(cleanup);

let bundle: InstalledBundle;
let renamedSource: string;
let home: string;
let repository: string;
let bundleRoot: string;

beforeAll(async () => {
  const parent = await temporaryDirectory('sdlc-snippets-');
  home = join(parent, 'home');
  await mkdir(home);
  const sdlcHome = await temporarySdlcHome();
  bundle = await installBundle({ version: '97.3.0', sdlcHome, home });
  bundleRoot = await realpath(bundle.directory);
  // The checkout the bundle was built from is renamed away: nothing installed may still reach it.
  renamedSource = join(dirname(bundle.source), 'source-renamed-away');
  await rename(bundle.source, renamedSource);
  repository = (await createLaunchRepository(parent, 'repository', bundle.directory)).directory;
}, TIME_LIMIT_MS);

interface Shell {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run a shell command with a temporary HOME that has no `.claude`, SDLC_HOME unset, and the given hook input on standard input. */
function shell(command: string, input = ''): Promise<Shell> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('sh', ['-c', command], { cwd: repository, env: { PATH: process.env.PATH, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

describe('WI-0284 agent snippets of an installed bundle', { timeout: TIME_LIMIT_MS }, () => {
  // SDLC-TEST-CASE: WI-0284-10000000_TC-SNIPPETS
  it('WI-0284-10000000_TC-SNIPPETS every agent snippet of an installed bundle runs with the checkout renamed away', async () => {
    const agentsDirectory = join(bundle.directory, '.claude', 'agents');
    const files = (await readdir(agentsDirectory)).filter((file) => file.endsWith('.md')).sort();
    expect(files.length).toBeGreaterThanOrEqual(9);
    let stateRuns = 0;
    let entryChecked = false;
    let repositoryLines = 0;
    for (const file of files) {
      const name = file.slice(0, -3);
      const text = await readFile(join(agentsDirectory, file), 'utf8');
      expect(text, file).not.toContain('$HOME/.claude/agents');
      expect(text, file).not.toContain(renamedSource);

      // The guard hook command names the guard file of the installed bundle and decides: it allows `ls` and refuses a push.
      const hook = /^ {10}command: '(.*)'$/mu.exec(text);
      expect(hook, file).not.toBeNull();
      const guardFile = /node "([^"]*sdlc-agent-guard\.mjs)"/u.exec(hook![1]!)?.[1];
      expect(guardFile, file).toBeDefined();
      expect(resolve(guardFile!).startsWith(`${bundleRoot}/`), `${file}: ${guardFile}`).toBe(true);
      expect(await realpath(guardFile!), file).toBe(join(bundleRoot, '.claude', 'hooks', 'sdlc-agent-guard.mjs'));
      const allowed = await shell(hook![1]!, JSON.stringify({ agent_type: name, tool_name: 'Bash', cwd: repository, tool_input: { command: 'ls' } }));
      expect(allowed.code, `${file}: ${allowed.stderr}`).toBe(0);
      const refused = await shell(hook![1]!, JSON.stringify({ agent_type: name, tool_name: 'Bash', cwd: repository, tool_input: { command: REFUSED_COMMAND } }));
      expect(refused.code, `${file}: ${refused.stderr}`).toBe(2);
      expect(`${allowed.stderr}${refused.stderr}`, file).not.toContain(renamedSource);

      // The state script form runs `config --key commitTrailer`.
      const state = /(node "[^"]*sdlc-orchestrator-state\.mjs")/u.exec(text)?.[1];
      if (state !== undefined) {
        const result = await shell(`${state} config --key commitTrailer`);
        expect(result.code, `${file}: ${result.stderr}`).toBe(0);
        expect(`${result.stdout}${result.stderr}`, file).not.toContain(renamedSource);
        stateRuns += 1;
      }

      // The `SDLC_REPO` line evaluates to the installed bundle's directory.
      for (const line of text.split('\n').filter((entry) => /^\s*SDLC_REPO="/u.test(entry))) {
        const result = await shell(`${line.trim()}\nprintf '%s' "$SDLC_REPO"`);
        expect(result.code, `${file}: ${result.stderr}`).toBe(0);
        expect(result.stdout, file).toBe(bundleRoot);
        repositoryLines += 1;
      }

      if (name === 'sdlc-claude-entry') {
        entryChecked = true;
        const sdlc = /`SDLC`\s+stands for `(node "[^"]*cli\.js")`/u.exec(text)?.[1];
        expect(sdlc, file).toBeDefined();
        const version = await shell(`${sdlc} --version`);
        expect(version.code, version.stderr).toBe(0);
        expect(version.stdout.trim(), file).toBe(bundle.version);
        const scripts = /`SCRIPTS` stands for `"([^"]*)"`/u.exec(text)?.[1];
        expect(scripts, file).toBeDefined();
        expect(await realpath(scripts!), file).toBe(join(bundleRoot, '.claude', 'scripts'));
        const named = [...new Set([...text.matchAll(/SCRIPTS\/([\w.-]+\.mjs)/gu)].map((match) => match[1]!))];
        expect(named.length, file).toBeGreaterThan(0);
        const entryState = await shell(`node "${join(scripts!, 'sdlc-orchestrator-state.mjs')}" config --key commitTrailer`);
        expect(entryState.code, entryState.stderr).toBe(0);
        stateRuns += 1;
        for (const script of named) {
          const exists = await shell(`test -f "${join(scripts!, script)}"`);
          expect(exists.code, `${file}: ${script}`).toBe(0);
        }
      }
    }
    expect(entryChecked).toBe(true);
    expect(stateRuns).toBeGreaterThanOrEqual(9);
    expect(repositoryLines).toBeGreaterThanOrEqual(9);
  });
});
