import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import type { ModelFunctionModuleSnapshot } from './model-function-module.js';
import { MODEL_READ_ERROR_CODES, readRepositoryText } from './model-repository-read.js';

/**
 * The runner of a model policy's trusted function (WI-0335): `runModelFunction` calls the module's function once, in a
 * worker thread, with a deep-frozen context and decision, under one lifetime budget, validates what it returns and
 * removes the worker and the temporary directory whatever happens. Every failure is a refusal with a stable code and
 * no decision. The worker is what makes the call terminable; it is not a sandbox: the module is trusted code of the
 * owner's account, and nothing keeps it from the files or the network. Nothing in dispatch calls the runner (WI-0336).
 */

export const MODEL_FUNCTION_CODES = [
  'timeout-invalid', 'export-missing', 'module-init-failed', 'function-threw', 'function-rejected', 'invalid-return', 'timeout', 'worker-failed',
] as const;
export type ModelFunctionCode = (typeof MODEL_FUNCTION_CODES)[number];

const MESSAGES: Readonly<Record<ModelFunctionCode, string>> = {
  'timeout-invalid': 'the time budget of the model function is not an integer from 1 to modelFunction.maxTimeoutMs',
  'export-missing': 'the module of the model function does not export the named function',
  'module-init-failed': 'the module of the model function could not be loaded',
  'function-threw': 'the model function threw',
  'function-rejected': 'the Promise of the model function was rejected',
  'invalid-return': 'the model function returned neither undefined nor exactly {model, reason} with a model alias or null and a valid reason',
  'timeout': 'the model function did not finish within its time budget',
  'worker-failed': 'the worker of the model function failed',
};

/** The longest reason, in characters (code points), after trimming. */
const MAX_REASON_LENGTH = 512;
/** The longest delay a timer takes. */
const MAX_TIMER_DELAY = 2_147_483_647;

export type ModelFunctionAlias = 'sonnet' | 'opus' | 'haiku' | 'fable';

/** The declarative decision the function is given. */
export interface ModelFunctionDecision {
  readonly model: ModelFunctionAlias | null;
  readonly source: string;
  readonly rule: string | null;
  readonly reason: string | null;
}

/** What of the stage context (model-selection-context/v1) the runner itself reads; the function receives all of it. */
export interface ModelFunctionContext {
  readonly source: { readonly commit: string };
  readonly workItem: { readonly id: string };
}

export interface ModelFunctionReplacement {
  readonly model: ModelFunctionAlias | null;
  readonly reason: string;
}

export interface ModelFunctionRefusal {
  readonly ok: false;
  readonly code: ModelFunctionCode;
  readonly message: string;
}

export type ModelFunctionOutcome =
  /** `result` undefined keeps the declarative decision. */
  | { readonly ok: true; readonly result: ModelFunctionReplacement | undefined }
  | ModelFunctionRefusal;

export interface ModelFunctionLimits {
  readonly timeoutMs: number;
  readonly maxTimeoutMs: number;
}

export type ModelFunctionBudget =
  | { readonly ok: true; readonly timeoutMs: number }
  | { readonly ok: false; readonly code: 'timeout-invalid'; readonly message: string };

export interface RunModelFunctionOptions {
  readonly snapshot: ModelFunctionModuleSnapshot;
  /** A path inside the repository; the context holds none. */
  readonly repository: string;
  readonly context: ModelFunctionContext;
  readonly decision: ModelFunctionDecision;
  /** The `modelFunction` configuration. */
  readonly modelFunction: ModelFunctionLimits;
  /** The host side of `context.read`; default: `readRepositoryText` at `context.source.commit` for `context.workItem.id`. */
  readonly read?: (path: string) => Promise<string | undefined>;
  /** The directory the private temporary directory of the run is made in; default: the system temporary directory. */
  readonly scratchRoot?: string;
}

/** The budget of one run: the declared `timeoutMs`, else `modelFunction.timeoutMs`, at most `modelFunction.maxTimeoutMs`. */
export function resolveModelFunctionBudget(declared: { readonly timeoutMs?: unknown }, modelFunction: ModelFunctionLimits): ModelFunctionBudget {
  const value = declared.timeoutMs === undefined ? modelFunction.timeoutMs : declared.timeoutMs;
  const positive = (number: unknown): number is number => Number.isInteger(number) && (number as number) >= 1;
  return positive(value) && positive(modelFunction.maxTimeoutMs) && value <= modelFunction.maxTimeoutMs
    ? { ok: true, timeoutMs: value }
    : { ok: false, code: 'timeout-invalid', message: MESSAGES['timeout-invalid'] };
}

let liveWorkers = 0;

/** The number of workers of this module that were started and have not exited. */
export const liveModelFunctionWorkers = (): number => liveWorkers;

/**
 * The entry of the worker, as CommonJS source so that it is the same from the TypeScript sources, from dist/ and from
 * a bundle. It talks to the host over a port of its own and describes what the function returned; the host judges it.
 */
const WORKER_SOURCE = `'use strict';
const { workerData } = require('node:worker_threads');
const { port, moduleUrl, exportName, context, decision } = workerData;
for (const key of Object.keys(workerData)) delete workerData[key];
const send = port.postMessage.bind(port);
const pending = new Map();
let reads = 0;
const readError = (code) => Object.assign(new Error('context.read refused the path: ' + code), { code });
// The listener also keeps the thread alive, so a Promise that never settles ends at the budget, not as a worker exit.
port.on('message', ({ id, text, code }) => {
  const read = pending.get(id);
  pending.delete(id);
  if (read === undefined) return;
  if (code === undefined) read.resolve(text);
  else read.reject(readError(code));
});
const read = Object.freeze((path) => new Promise((resolve, reject) => {
  if (typeof path !== 'string') {
    reject(readError('read-path-invalid'));
    return;
  }
  reads += 1;
  pending.set(reads, { resolve, reject });
  send({ type: 'read', id: reads, path });
}));
const freeze = (value) => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
};
const describe = (value) => {
  if (value === undefined) return { kind: 'undefined' };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { kind: 'other' };
  const keys = Reflect.ownKeys(value).map((key) => (typeof key === 'string' ? key : null));
  return { kind: 'object', keys, model: value.model, reason: value.reason };
};
const call = async () => {
  let namespace;
  try {
    namespace = await import(moduleUrl);
  } catch {
    return { code: 'module-init-failed' };
  }
  const selected = namespace[exportName];
  if (typeof selected !== 'function') return { code: 'export-missing' };
  context.read = read;
  let returned;
  let then;
  try {
    returned = selected(freeze(context), freeze(decision));
    then = returned === null || returned === undefined ? undefined : returned.then;
  } catch {
    return { code: 'function-threw' };
  }
  if (typeof then === 'function') {
    try {
      returned = await returned;
    } catch {
      return { code: 'function-rejected' };
    }
  }
  try {
    return { returned: describe(returned) };
  } catch {
    return { code: 'invalid-return' };
  }
};
call().then((outcome) => {
  try {
    send({ type: 'outcome', ...outcome });
  } catch {
    // What the function returned cannot be cloned, for example a function.
    send({ type: 'outcome', code: 'invalid-return' });
  }
});
`;

interface Described {
  readonly kind: 'undefined' | 'other' | 'object';
  readonly keys?: ReadonlyArray<string | null>;
  readonly model?: unknown;
  readonly reason?: unknown;
}

type WorkerMessage =
  | { readonly type: 'read'; readonly id: number; readonly path: string }
  | { readonly type: 'outcome'; readonly code?: ModelFunctionCode; readonly returned?: Described };

/** How a run of the worker ended: with what the function returned, or with the code of its failure. */
type Ending = { readonly code: ModelFunctionCode } | { readonly code?: undefined; readonly returned: Described };

let modelAliases: readonly string[] | undefined;
/** The model aliases of the configuration module of the sdlc root this module belongs to. */
function aliases(): readonly string[] {
  modelAliases ??= (createRequire(import.meta.url)('../../.claude/scripts/sdlc-configuration.mjs') as { MODEL_ALIASES: readonly string[] }).MODEL_ALIASES;
  return modelAliases;
}

/** The valid return the description stands for, or undefined when it is none. */
function validated(returned: Described): { readonly result: ModelFunctionReplacement | undefined } | undefined {
  if (returned.kind === 'undefined') return { result: undefined };
  const { keys, model, reason } = returned;
  if (returned.kind !== 'object' || keys?.length !== 2 || !keys.includes('model') || !keys.includes('reason')) return undefined;
  if (model !== null && !(typeof model === 'string' && aliases().includes(model))) return undefined;
  if (typeof reason !== 'string' || /\p{Cc}/u.test(reason)) return undefined;
  const trimmed = reason.trim();
  const length = [...trimmed].length;
  if (length < 1 || length > MAX_REASON_LENGTH) return undefined;
  return { result: { model: model as ModelFunctionAlias | null, reason: trimmed } };
}

interface Call {
  readonly moduleUrl: string;
  readonly exportName: string;
  readonly context: ModelFunctionContext;
  readonly decision: ModelFunctionDecision;
  readonly read: (path: string) => Promise<string | undefined>;
  readonly timeoutMs: number;
}

/** Runs one call in a worker of its own and returns once the worker has ended. */
async function callInWorker(call: Call): Promise<Ending> {
  const { port1: port, port2: remote } = new MessageChannel();
  let settle!: (ending: Ending) => void;
  const ended = new Promise<Ending>((done) => { settle = done; });
  // The budget starts before the worker does.
  const timer = setTimeout(() => settle({ code: 'timeout' }), Math.min(call.timeoutMs, MAX_TIMER_DELAY));
  let worker: Worker | undefined;
  let exited: Promise<void> | undefined;
  try {
    const { moduleUrl, exportName, context, decision } = call;
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      // The module's output is discarded: it is not the host's, and it could hold what the module read.
      stdout: true,
      stderr: true,
      workerData: { port: remote, moduleUrl, exportName, context, decision },
      transferList: [remote],
    });
    liveWorkers += 1;
    exited = new Promise((done) => {
      worker!.once('exit', () => {
        liveWorkers -= 1;
        done();
      });
    });
    worker.stdout.resume();
    worker.stderr.resume();

    const reply = (message: { id: number; text?: string | undefined; code?: string }): void => {
      try {
        port.postMessage(message);
      } catch {
        settle({ code: 'worker-failed' });
      }
    };
    const receive = (message: WorkerMessage): void => {
      if (message.type === 'outcome') {
        settle(message.code === undefined ? { returned: message.returned! } : { code: message.code });
        return;
      }
      const { id, path } = message;
      Promise.resolve().then(() => call.read(path)).then(
        (text) => reply({ id, text }),
        (error: unknown) => {
          // A refused path is the function's to handle; a read that failed otherwise fails the run.
          const code = (error as { code?: unknown } | undefined)?.code;
          if ((MODEL_READ_ERROR_CODES as readonly unknown[]).includes(code)) reply({ id, code: code as string });
          else settle({ code: 'worker-failed' });
        },
      );
    };
    port.on('message', receive);
    port.on('messageerror', () => settle({ code: 'worker-failed' }));
    const gone = (): void => {
      // What the worker posted before it ended may not be delivered yet.
      for (let next = receiveMessageOnPort(port); next !== undefined; next = receiveMessageOnPort(port)) {
        const message = next.message as WorkerMessage;
        if (message.type === 'outcome') receive(message);
      }
      settle({ code: 'worker-failed' });
    };
    worker.on('error', gone);
    worker.on('exit', gone);
    return await ended;
  } finally {
    clearTimeout(timer);
    port.close();
    if (worker !== undefined) {
      await worker.terminate();
      await exited;
    }
  }
}

/** Gives the owner write permission on `path` and everything below it, without following a symbolic link. */
async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  await chmod(path, info.mode | (info.isDirectory() ? 0o700 : 0o200));
  if (info.isDirectory()) for (const name of await readdir(path)) await makeWritable(join(path, name));
}

/**
 * Runs the function of `options.snapshot` once and returns `{ ok: true, result }`, or a refusal with a stable code:
 * `timeout-invalid` (no worker is started), `module-init-failed`, `export-missing`, `function-threw`,
 * `function-rejected`, `invalid-return`, `timeout` and `worker-failed`. Its message is built from the code and the
 * module's declared path only. It never throws, falls back to no model, and returns after the worker has ended and the
 * temporary directory is removed.
 */
export async function runModelFunction(options: RunModelFunctionOptions): Promise<ModelFunctionOutcome> {
  const { snapshot } = options;
  const refuse = (code: ModelFunctionCode): ModelFunctionRefusal => ({ ok: false, code, message: `${MESSAGES[code]}: ${snapshot.path}` });
  const budget = resolveModelFunctionBudget(snapshot, options.modelFunction);
  if (!budget.ok) return refuse(budget.code);

  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(options.scratchRoot ?? tmpdir(), 'sdlc-model-function-'));
    const file = join(directory, 'module.mjs');
    await writeFile(file, snapshot.bytes, { mode: 0o400 });
    // The commit and the work item are taken once, before the function runs.
    const commit = options.context.source.commit;
    const workItemId = options.context.workItem.id;
    const ending = await callInWorker({
      moduleUrl: pathToFileURL(file).href,
      exportName: snapshot.export,
      context: options.context,
      decision: options.decision,
      read: options.read ?? ((path) => readRepositoryText(options.repository, commit, workItemId, path)),
      timeoutMs: budget.timeoutMs,
    });
    if (ending.code !== undefined) return refuse(ending.code);
    const valid = validated(ending.returned);
    return valid === undefined ? refuse('invalid-return') : { ok: true, result: valid.result };
  } catch {
    return refuse('worker-failed');
  } finally {
    if (directory !== undefined) {
      try {
        await makeWritable(directory);
        await rm(directory, { recursive: true, force: true });
      } catch {
        // The outcome of the run stands; a directory that cannot be removed is left to the system's cleanup.
      }
    }
  }
}
