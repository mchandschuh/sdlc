#!/usr/bin/env node
// Shows the sdlc agents that are running in one repository, one row per work item, in ascending
// work-item order, followed by what is waiting for the user.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-status.mjs [--repository <path>] [--watch [seconds]] [--line] [--json]
//
//   (default)   Print the table once.
//   --watch     Redraw every few seconds (default 5) until interrupted. Run it in a second terminal pane.
//   --line      Compact output for Claude Code's status line: a summary line, then one line per running
//               agent (at most --max-rows, default 6). Reads the status-line JSON on standard input to
//               find the session's directory.
//   --json      Print the rows as JSON.
//
// It reads the claims the dispatcher writes and the dispatch classification; it changes nothing.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { classifyRepository } from './sdlc-dispatch-preview.mjs';
import { repositoryRoot } from './sdlc-orchestrator-lib.mjs';

const WAITING_STAGES = ['plan', 'plan-revise', 'strategy-review', 'plan-integrate', 'implement', 'resume', 'rework', 'review', 'integrate'];

function elapsed(since, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  if (!Number.isFinite(seconds)) return '?';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

/** What a needs-user attention entry is listed as: its work item, the primary tip a gate failed on, or its lock. */
function attentionLabel(entry) {
  if (entry.kind === 'primary-gates-failed') return `primary ${entry.branch} ${String(entry.commit).slice(0, 12)}`;
  return entry.workItemId ?? `${entry.lock} lock`;
}

/** Numeric-aware ascending order, with the steward (which has no work item) last. */
function byWorkItem(left, right) {
  if ((left.workItemId === 'steward') !== (right.workItemId === 'steward')) return left.workItemId === 'steward' ? 1 : -1;
  return left.workItemId.localeCompare(right.workItemId, 'en', { numeric: true });
}

/** The status of one repository: running agents by work item, items waiting for the user, queue counts. */
export function status(root) {
  const report = classifyRepository(root);
  const itemOf = new Map(report.items.map((item) => [item.workItemId, item]));
  const running = report.claims
    .filter((claim) => !claim.stale)
    .map((claim) => ({
      workItemId: claim.workItemId,
      title: itemOf.get(claim.workItemId)?.title ?? (claim.workItemId === 'steward' ? 'process review' : ''),
      agent: String(claim.agent ?? '').replace(/^sdlc-/u, ''),
      stage: claim.stage,
      round: claim.round,
      since: claim.at,
      elapsed: elapsed(claim.at),
    }))
    .sort(byWorkItem);
  const needsUser = [
    ...report.items.filter((item) => item.stage === 'needs-user').map((item) => ({ workItemId: item.workItemId, reason: item.reason })),
    ...report.attention.filter((entry) => entry.stage === 'needs-user').map((entry) => ({ workItemId: attentionLabel(entry), reason: entry.reason })),
  ].sort(byWorkItem);
  const claimed = new Set(report.claims.map((claim) => claim.workItemId));
  const waiting = {};
  for (const item of report.items) {
    if (WAITING_STAGES.includes(item.stage) && !claimed.has(item.workItemId)) waiting[item.stage] = (waiting[item.stage] ?? 0) + 1;
  }
  const blocked = report.items.filter((item) => item.stage === 'blocked').length;
  return { repository: root, entry: report.entry, caps: report.caps, capacity: report.capacity ?? {}, running, needsUser, waiting, blocked };
}

function clip(text, width) {
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
}

function table(rows, columns) {
  const widths = columns.map((column) => Math.max(column.header.length, ...rows.map((row) => String(row[column.key] ?? '').length)));
  const line = (cells) => cells.map((cell, index) => String(cell).padEnd(widths[index])).join('  ').trimEnd();
  return [line(columns.map((column) => column.header)), line(widths.map((width) => '-'.repeat(width))), ...rows.map((row) => line(columns.map((column) => row[column.key] ?? '')))];
}

function summary(result) {
  const waiting = Object.entries(result.waiting).map(([stage, count]) => `${count} ${stage}`);
  const parts = [`${result.running.length} running`];
  if (waiting.length > 0) parts.push(`waiting: ${waiting.join(', ')}`);
  if (result.blocked > 0) parts.push(`${result.blocked} blocked`);
  if (result.needsUser.length > 0) parts.push(`${result.needsUser.length} need you`);
  // Reserve use (WI-0237): each role running more agents than its caps, as `<role> <running>/<caps>+<urgentCaps>`.
  const reserve = Object.entries(result.capacity ?? {})
    .filter(([, role]) => role.running > role.caps)
    .map(([name, role]) => `${name} ${role.running}/${role.caps}+${role.urgentCaps}`);
  if (reserve.length > 0) parts.push(`reserve: ${reserve.join(', ')}`);
  return parts.join(' | ');
}

function renderFull(result) {
  const lines = [`sdlc ${result.repository}${result.entry?.alive ? `  (session "${result.entry.name}", pid ${result.entry.pid})` : '  (no orchestrator session)'}`, summary(result), ''];
  if (result.running.length === 0) {
    lines.push('No agents are running.');
  } else {
    const rows = result.running.map((row) => ({ ...row, title: clip(row.title, 44), round: row.round ?? '' }));
    lines.push(...table(rows, [
      { key: 'workItemId', header: 'Work item' }, { key: 'agent', header: 'Agent' }, { key: 'stage', header: 'Stage' },
      { key: 'round', header: 'Round' }, { key: 'elapsed', header: 'Running' }, { key: 'title', header: 'Title' },
    ]));
  }
  if (result.needsUser.length > 0) {
    lines.push('', 'Waiting for you:');
    for (const entry of result.needsUser) lines.push(`  ${entry.workItemId}: ${entry.reason}`);
  }
  return lines.join('\n');
}

function renderLine(result, maxRows) {
  const lines = [`sdlc: ${summary(result)}`];
  for (const row of result.running.slice(0, maxRows)) {
    lines.push(`  ${row.workItemId}  ${row.agent} ${row.stage}${row.round ? ` r${row.round}` : ''}  ${row.elapsed}`);
  }
  if (result.running.length > maxRows) lines.push(`  and ${result.running.length - maxRows} more`);
  return lines.join('\n');
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith('--') ? true : value;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  let start = typeof option(argv, 'repository') === 'string' ? option(argv, 'repository') : undefined;
  if (start === undefined && argv.includes('--line') && !process.stdin.isTTY) {
    // Claude Code pipes the session as JSON to a status-line command.
    try {
      const session = JSON.parse(readFileSync(0, 'utf8'));
      start = session?.workspace?.project_dir ?? session?.workspace?.current_dir ?? session?.cwd;
    } catch {
      // no usable input; fall back to the working directory
    }
  }
  const root = repositoryRoot(start ?? process.cwd());
  if (!root) {
    if (argv.includes('--line')) process.exit(0);
    console.error(`Not inside a Git repository: ${start ?? process.cwd()}`);
    process.exit(1);
  }
  const maxRows = Number(option(argv, 'max-rows')) || 6;
  const draw = () => {
    try {
      const result = status(root);
      if (argv.includes('--json')) return JSON.stringify(result, null, 2);
      return argv.includes('--line') ? renderLine(result, maxRows) : renderFull(result);
    } catch (error) {
      return `sdlc: status unavailable (${error instanceof Error ? error.message : String(error)})`;
    }
  };
  const watch = option(argv, 'watch');
  if (watch === undefined) {
    console.log(draw());
  } else {
    const interval = Math.max(2, Number(watch) || 5) * 1000;
    const redraw = () => process.stdout.write(`\x1b[2J\x1b[H${draw()}\n\n${new Date().toLocaleTimeString()}  refreshing every ${interval / 1000}s, Ctrl+C to stop\n`);
    redraw();
    setInterval(redraw, interval);
  }
}
