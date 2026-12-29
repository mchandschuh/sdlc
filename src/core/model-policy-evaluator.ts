import { MAX_WHEN_DEPTH, type ModelAlias, type ModelPolicy, type ModelPolicyRole, type ModelPolicySource } from './model-policy.js';
import type { ModelSelectionContext } from './model-selection-context.js';

/**
 * The evaluator of the model policy (WI-0334): the decision of one planner or implementer start from a validated policy
 * (WI-0332) and a stage context (WI-0333). Every function here is pure and synchronous: it reads no file, clock,
 * configuration or environment and changes no argument. The policy function is not loaded or run here (WI-0335), and
 * nothing in dispatch calls the evaluator yet (WI-0336).
 */

/** A decision of the policy itself. A null `model` is a decision too: the agent definition decides. */
export interface ModelPolicyDecision {
  readonly ok: true;
  readonly model: ModelAlias | null;
  readonly source: 'upgrade' | 'rule' | 'default';
  /** The name of the rule that decided, or null. */
  readonly rule: string | null;
  readonly reason: string;
}

/** A decision that the result of the policy's function replaced. */
export interface ModelFunctionDecision {
  readonly ok: true;
  readonly model: ModelAlias | null;
  readonly source: 'function';
  readonly rule: null;
  readonly reason: string;
  /** The decision the function replaced. */
  readonly declarative: ModelPolicyDecision;
}

export type ModelDecision = ModelPolicyDecision | ModelFunctionDecision;

/** Why there is no decision. */
export interface ModelEvaluationRefusal {
  readonly ok: false;
  readonly code: 'when-too-deep';
  readonly message: string;
}

export type ModelEvaluation = ModelPolicyDecision | ModelEvaluationRefusal;

/** What the policy function returned, after the function worker has validated it (WI-0335). */
export interface ModelFunctionResult {
  readonly model: ModelAlias | null;
  readonly reason: string;
}

type Mapping = Readonly<Record<string, unknown>>;

const LOGICAL_KEYS: ReadonlySet<string> = new Set(['any', 'all', 'not']);

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `when` mappings nested under the logical key `key`: the operand of `not`, the entries of `any` and `all`. */
function nestedWhens(key: string, operand: unknown): readonly Mapping[] {
  const entries = key === 'not' ? [operand] : Array.isArray(operand) ? operand : [];
  return entries.filter(isMapping);
}

/** Whether `when`, `depth` logical levels below the rule's `when`, nests deeper than the validator accepts. */
function tooDeep(when: Mapping, depth: number): boolean {
  return Object.entries(when).some(([key, operand]) => LOGICAL_KEYS.has(key)
    && (depth >= MAX_WHEN_DEPTH || nestedWhens(key, operand).some((nested) => tooDeep(nested, depth + 1))));
}

/** The value of the leaf `path` of the context; undefined when the context holds nothing there. */
function leaf(context: ModelSelectionContext, path: string): unknown {
  let value: unknown = context;
  for (const segment of path.split('.')) {
    if (!isMapping(value) || !Object.hasOwn(value, segment)) return undefined;
    value = value[segment];
  }
  return value;
}

/** Whether the value of one leaf satisfies its operand. Comparison is strict: nothing is coerced. */
function satisfies(value: unknown, operand: unknown): boolean {
  const present = value !== undefined && value !== null;
  if (Array.isArray(operand)) return present && operand.includes(value);
  if (!isMapping(operand)) return present && value === operand;
  if ('exists' in operand) return present === operand.exists;
  if (!present) return false;
  if ('not' in operand) return value !== operand.not;
  const { min, max } = operand;
  if (typeof value !== 'number' || (min === undefined && max === undefined)) return false;
  return (min === undefined || (typeof min === 'number' && value >= min)) && (max === undefined || (typeof max === 'number' && value <= max));
}

/** Whether every entry of `when` holds for the context. */
function holds(context: ModelSelectionContext, when: Mapping): boolean {
  return Object.entries(when).every(([key, operand]) => {
    if (!LOGICAL_KEYS.has(key)) return satisfies(leaf(context, key), operand);
    const nested = nestedWhens(key, operand);
    if (key === 'any') return nested.some((entry) => holds(context, entry));
    const all = nested.every((entry) => holds(context, entry));
    return key === 'all' ? all : !all;
  });
}

const described = (model: ModelAlias | null): string => model ?? 'no model, so the agent definition decides';

function decision(model: ModelAlias | null, source: ModelPolicyDecision['source'], rule: string | null, reason: string): ModelPolicyDecision {
  return { ok: true, model, source, rule, reason };
}

/**
 * The model of the start the context describes. An upgraded planner takes `roles.planner.upgrade` when the policy has
 * one, before any rule; otherwise the first rule of the context's role whose `when` holds decides, and without one the
 * role's `default`. A rule that nests `any`, `all` and `not` deeper than MAX_WHEN_DEPTH refuses the evaluation when it
 * is reached.
 */
export function evaluateModelPolicy(policy: ModelPolicy, context: ModelSelectionContext): ModelEvaluation {
  const name = `roles.${context.role}`;
  const role: ModelPolicyRole = policy.roles[context.role];
  if (context.role === 'planner' && context.planning?.upgraded === true && role.upgrade !== undefined) {
    return decision(role.upgrade, 'upgrade', null, `the planner is upgraded, so ${name}.upgrade decides: ${described(role.upgrade)}`);
  }
  for (const rule of role.rules) {
    if (tooDeep(rule.when, 0)) {
      return { ok: false, code: 'when-too-deep', message: `rule "${rule.name}" of ${name} nests any, all and not deeper than ${MAX_WHEN_DEPTH} logical levels below its when` };
    }
    if (holds(context, rule.when)) {
      return decision(rule.model, 'rule', rule.name, `rule "${rule.name}" is the first rule of ${name} that holds: ${described(rule.model)}`);
    }
  }
  return decision(role.default, 'default', null, `no rule of ${name} holds, so ${name}.default decides: ${described(role.default)}`);
}

/**
 * The decision after the policy function, the final authority: `undefined` keeps `declarative`, and a result replaces
 * it, an upgrade included and also with a null model. The result was validated by the caller (WI-0335).
 */
export function applyModelFunctionResult(declarative: ModelPolicyDecision, result: ModelFunctionResult | undefined): ModelDecision {
  if (result === undefined) return declarative;
  return { ok: true, model: result.model, source: 'function', rule: null, reason: result.reason, declarative };
}

export interface ModelPolicyDiagnostic {
  readonly code: 'legacy-model-keys';
  /** The legacy configuration keys that the selected policy supersedes, with their configured values. */
  readonly keys: { readonly 'planner.model': ModelAlias; readonly 'planner.upgradeModel': ModelAlias };
  /** The policy paths that replace them. */
  readonly replacements: readonly string[];
  readonly message: string;
}

/**
 * The deprecation diagnostic of a selected policy: it supersedes `planner.model` and `planner.upgradeModel`. None for
 * the built-in policy, which is built from those keys. It changes no decision and no selection.
 */
export function modelPolicyDiagnostics(source: ModelPolicySource, configuration: ModelSelectionContext['configuration']): readonly ModelPolicyDiagnostic[] {
  if (source === 'built-in') return [];
  const { model, upgradeModel } = configuration.planner;
  return [{
    code: 'legacy-model-keys',
    keys: { 'planner.model': model, 'planner.upgradeModel': upgradeModel },
    replacements: ['roles.planner.default', 'roles.planner.upgrade'],
    message: `the ${source} model policy supersedes the legacy keys planner.model (${model}) and planner.upgradeModel (${upgradeModel}), `
      + 'which change no decision; set roles.planner.default and roles.planner.upgrade in the policy instead',
  }];
}
