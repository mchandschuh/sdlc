import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type MutationVerificationCode = 'UNRECEIPTED_TASK_MUTATION' | 'RECEIPT_TASK_MISMATCH' | 'RECEIPT_ORPHANED' | 'RECEIPT_INVALID';
export interface MutationVerificationFinding { readonly code: MutationVerificationCode; readonly message: string; readonly path?: string }
export interface MutationVerificationReport { readonly valid: boolean; readonly findings: readonly MutationVerificationFinding[] }

const execFileAsync = promisify(execFile);
const TASK_PATH = /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/steps\/(.+\.(?:yaml|yml|json))$/u;
const RECEIPT_PATH = /^\.docs\/work-items\/([A-Z]{1,10}-[0-9]+)\/\.sdlc\/receipts\/(.+\.json)$/u;

async function git(repositoryRoot: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' })).stdout;
}

async function blob(repositoryRoot: string, revision: string, path: string): Promise<string | null> {
  try { return await git(repositoryRoot, ['show', `${revision}:${path}`]); } catch { return null; }
}

async function indexBlob(repositoryRoot: string, path: string): Promise<string | null> {
  try { return await git(repositoryRoot, ['show', `:${path}`]); } catch { return null; }
}

export async function verifyWorkItemMutations(repositoryRoot: string, workItemId: string): Promise<MutationVerificationReport> {
  const reference = await git(repositoryRoot, ['rev-parse', 'HEAD']).then((value) => value.trim());
  const changed = (await git(repositoryRoot, ['diff', '--cached', '--name-status', '-z'])).split('\0').filter(Boolean);
  const taskChanges = new Map<string, string>();
  const receiptChanges = new Set<string>();
  for (let index = 0; index < changed.length; index += 2) {
    const status = changed[index] ?? '';
    const path = changed[index + 1] ?? '';
    const task = TASK_PATH.exec(path);
    const receipt = RECEIPT_PATH.exec(path);
    if (task?.[1] === workItemId && !path.includes('/.sdlc/')) taskChanges.set(path, status);
    if (receipt?.[1] === workItemId) receiptChanges.add(path);
  }
  const findings: MutationVerificationFinding[] = [];
  for (const [path, status] of taskChanges) {
    const before = await blob(repositoryRoot, reference, path);
    const after = await indexBlob(repositoryRoot, path);
    if (before === null || after === null || before === after || status.startsWith('A')) continue;
    // This phase verifier deliberately uses conservative content inspection: result or
    // task.status changes require a receipt; intent-only changes remain planning-safe
    // when the reference and candidate lifecycle statuses are both planned.
    const beforeResult = before.match(/\n\s+result:\s*\n/gu)?.length ?? 0;
    const afterResult = after.match(/\n\s+result:\s*\n/gu)?.length ?? 0;
    const beforeStatus = before.match(/\n\s+status:\s*([^\n]+)/u)?.[1]?.trim();
    const afterStatus = after.match(/\n\s+status:\s*([^\n]+)/u)?.[1]?.trim();
    const protectedChange = beforeResult !== afterResult || before.includes('result:') !== after.includes('result:') || beforeStatus !== afterStatus || before.includes('processingStatus:') !== after.includes('processingStatus:');
    if (protectedChange && receiptChanges.size === 0) findings.push({ code: 'UNRECEIPTED_TASK_MUTATION', path, message: `Task mutation ${path} changes result or lifecycle status without a staged receipt.` });
  }
  return { valid: findings.length === 0, findings };
}