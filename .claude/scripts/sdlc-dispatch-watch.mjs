#!/usr/bin/env node
// Watches the dispatch classification and prints one JSON line whenever the set of actionable stages
// changes (and once at start). Intended to run under Claude Code's Monitor tool, so the watching session
// is woken only when there is something new to dispatch.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-dispatch-watch.mjs [--repository <path>] [--interval <seconds>]

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { classifyRepository } from './sdlc-dispatch-preview.mjs';

export const ACTIONABLE_STAGES = new Set(['plan', 'implement', 'review', 'rework', 'integrate', 'needs-user']);

/** A stable signature of everything that could change what the dispatcher should start. */
export function actionableSignature(report) {
  const items = report.items
    .filter((item) => ACTIONABLE_STAGES.has(item.stage))
    .map((item) => `${item.workItemId}:${item.stage}:${item.round ?? ''}`);
  const locks = `planner=${report.locks.planner ? 'held' : 'free'};integrator=${report.locks.integrator ? 'held' : 'free'}`;
  return `${locks}|${items.join(',')}`;
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  const start = option(argv, 'repository') ?? process.cwd();
  const interval = Math.max(10, Number(option(argv, 'interval') ?? 60)) * 1000;
  const root = execFileSync('git', ['-C', start, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  let previous;
  const tick = () => {
    let report;
    try {
      report = classifyRepository(root);
    } catch (error) {
      console.log(JSON.stringify({ event: 'dispatch-error', message: error instanceof Error ? error.message : String(error) }));
      return;
    }
    const signature = actionableSignature(report);
    if (signature === previous) return;
    previous = signature;
    const actionable = report.items.filter((item) => ACTIONABLE_STAGES.has(item.stage)).map((item) => ({ workItemId: item.workItemId, stage: item.stage, round: item.round }));
    console.log(JSON.stringify({ event: 'dispatch-changed', repository: root, locks: report.locks, actionable }));
  };
  tick();
  setInterval(tick, interval);
}
