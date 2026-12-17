#!/usr/bin/env node
// Watches the dispatch classification and prints one JSON line whenever what the dispatcher should do
// changes (and once at start). Intended to run under Claude Code's Monitor tool, so the watching session
// is woken only when there is something new to start or to ask the user.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-dispatch-watch.mjs [--repository <path>] [--interval <seconds>]

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { classifyRepository } from './sdlc-dispatch-preview.mjs';

/**
 * A stable signature of everything the dispatcher acts on: agents to start and questions for the user,
 * including the request drafts awaiting the user's approval (`requests`, by key) and the id and state of every entry of
 * the human-questions inbox (`questions`, WI-0311), so a new entry or an answer committed by anyone changes it. A report
 * without `questions` adds none.
 */
export function actionableSignature(report) {
  const start = report.start.map((entry) => `${entry.workItemId}:${entry.stage}:${entry.round ?? ''}:${entry.model ?? ''}`);
  const ask = report.items.filter((item) => item.stage === 'needs-user').map((item) => `${item.workItemId}:${item.reason}`);
  const attention = report.attention.filter((entry) => entry.stage === 'needs-user').map((entry) => (entry.kind === 'primary-gates-failed' ? `${entry.kind}:${entry.branch}:${entry.commit}` : `${entry.kind}:${entry.lock ?? entry.workItemId ?? ''}`));
  const requests = (report.requests ?? []).map((entry) => entry.key);
  const questions = (report.questions ?? []).map((entry) => `${entry.questionId}:${entry.state}`);
  return JSON.stringify({ start, ask, attention, requests, questions });
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  const start = option(argv, 'repository') ?? process.cwd();
  const interval = Math.max(10, Number(option(argv, 'interval') ?? 60) || 60) * 1000;
  const root = execFileSync('git', ['-C', start, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  let previous;
  const tick = () => {
    let signature;
    let line;
    try {
      const report = classifyRepository(root);
      signature = actionableSignature(report);
      line = {
        event: 'dispatch-changed',
        repository: root,
        start: report.start.map((entry) => ({ workItemId: entry.workItemId, stage: entry.stage, agent: entry.agent })),
        needsUser: report.items.filter((item) => item.stage === 'needs-user').map((item) => item.workItemId),
        attention: report.attention.filter((entry) => entry.stage === 'needs-user').map((entry) => entry.kind),
        requests: (report.requests ?? []).map((entry) => entry.key),
      };
    } catch (error) {
      // Report an error once, not on every tick, so a persistent failure does not wake the session forever.
      const message = error instanceof Error ? error.message : String(error);
      signature = `error:${message}`;
      line = { event: 'dispatch-error', message };
    }
    if (signature === previous) return;
    previous = signature;
    console.log(JSON.stringify(line));
  };
  tick();
  setInterval(tick, interval);
}
