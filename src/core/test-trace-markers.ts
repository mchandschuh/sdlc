import { access, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { TraceabilityFinding } from './traceability-graph.js';

const execFileAsync = promisify(execFile);

export interface TraceMarkerEntry {
  readonly testCaseId: string;
  readonly taskUid: string;
  readonly path: string;
  readonly selector?: string;
  readonly traceMarker?: string;
}

export async function findTraceMarkerFindings(repositoryRoot: string, entries: readonly TraceMarkerEntry[]): Promise<readonly TraceabilityFinding[]> {
  const findings: TraceabilityFinding[] = [];
  const byMarker = new Map<string, TraceMarkerEntry[]>();
  for (const entry of entries) {
    if (!entry.traceMarker) {
      findings.push({ code: 'TRACE_TEST_MARKER_MISSING', severity: 'blocking', nodeIds: [`test-case:${entry.testCaseId}`], message: `Executable test implementation ${entry.testCaseId} has no traceMarker.`, path: entry.path });
      continue;
    }
    byMarker.set(entry.traceMarker, [...(byMarker.get(entry.traceMarker) ?? []), entry]);
    const path = resolve(repositoryRoot, entry.path);
    if (!(await access(path).then(() => true).catch(() => false))) {
      findings.push({ code: 'TRACE_TEST_SOURCE_UNTRACKED', severity: 'blocking', nodeIds: [`test-case:${entry.testCaseId}`], message: `Trace-marker source path does not exist: ${entry.path}.`, path: entry.path });
      continue;
    }
    try {
      await execFileAsync('git', ['-C', repositoryRoot, 'ls-files', '--error-unmatch', '--', entry.path], { encoding: 'utf8' });
    } catch {
      findings.push({ code: 'TRACE_TEST_SOURCE_UNTRACKED', severity: 'blocking', nodeIds: [`test-case:${entry.testCaseId}`], message: `Trace-marker source path is not tracked by Git: ${entry.path}.`, path: entry.path });
    }
    try {
      const status = (await execFileAsync('git', ['-C', repositoryRoot, 'status', '--porcelain=1', '--', entry.path], { encoding: 'utf8' })).stdout.trim();
      if (status) findings.push({ code: 'TRACE_TEST_SOURCE_STALE', severity: 'blocking', nodeIds: [`test-case:${entry.testCaseId}`], message: `Trace-marker source path has uncommitted changes: ${entry.path}.`, path: entry.path });
    } catch {
      // A repository-state failure is reported by the containing command boundary.
    }
    const source = await readFile(path, 'utf8');
    const matches = [...source.matchAll(new RegExp(entry.traceMarker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu'))];
    if (matches.length === 0) findings.push({ code: 'TRACE_TEST_MARKER_NOT_FOUND', severity: 'blocking', nodeIds: [`test-case:${entry.testCaseId}`], message: `Trace marker ${entry.traceMarker} was not found in ${entry.path}.`, path: entry.path });
    if (entry.selector && !source.includes(entry.selector)) findings.push({ code: 'TRACE_TEST_SELECTOR_NOT_FOUND', severity: 'blocking', nodeIds: [`test-case:${entry.testCaseId}`], message: `Test selector ${entry.selector} was not found in ${entry.path}.`, path: entry.path });
  }
  for (const [marker, markerEntries] of byMarker) {
    const distinctEntries = [...new Map(markerEntries.map((entry) => [`${entry.taskUid}\0${entry.testCaseId}\0${entry.path}`, entry])).values()];
    if (distinctEntries.length > 1) {
      findings.push({ code: 'TRACE_TEST_MARKER_DUPLICATE', severity: 'blocking', nodeIds: distinctEntries.map((entry) => `test-case:${entry.testCaseId}`).sort(), message: `Trace marker ${marker} is assigned to multiple test implementations.` });
      findings.push({ code: 'TRACE_TEST_MARKER_AMBIGUOUS', severity: 'blocking', nodeIds: distinctEntries.map((entry) => `test-case:${entry.testCaseId}`).sort(), message: `Trace marker ${marker} is ambiguous across multiple test implementations.` });
    }
  }
  return findings.sort((left, right) => left.code.localeCompare(right.code) || (left.path ?? '').localeCompare(right.path ?? '') || left.message.localeCompare(right.message));
}