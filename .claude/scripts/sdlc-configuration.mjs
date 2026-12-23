// The one configuration resolution of sdlc (WI-0283), shared by the CLI (src/core/configuration.ts loads this
// module with `createRequire`), scripts/launch.mjs, the orchestrator library and the dispatch classification.
//
// Layers, merged lowest first (objects member by member; arrays and every other value replace the value of the
// layers below), each named by the origin it reports:
//   defaults         <sdlc root>/config/defaults.json
//   user             <sdlc home>/config.json
//   user-repository  <sdlc home>/repositories/<slug>-<id8>/config.json  (never committed; <id8> = first 8 characters
//                    of the repository id of src/core/repository-identity.ts)
//   repository       .sdlc/config.json as committed on the primary branch (master, otherwise main); team policy keys
//                    only
//   environment      <SDLC_CONFIG>/config.json
//   flags            the launch options
// <sdlc home> is SDLC_HOME when it is set and not empty, otherwise <home directory>/.sdlc.
//
// This module is a build-free ES module with no top-level await: it is loaded synchronously from CommonJS
// (`require` of an ES module) and from the orchestrator scripts. It imports nothing of the sdlc repository when
// it is loaded: `readIdentitySync` loads the repository identity (dist/core/repository-identity.js) when it is first
// needed, unless the caller passes an `identity` function of its own.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const CONFIG_SCHEMA_V1 = 'https://schemas.handschuh.dev/sdlc/config/v1';
export const CONFIG_SCHEMA_V2 = 'https://schemas.handschuh.dev/sdlc/config/v2';
export const SESSION_SCHEMA = 'https://schemas.handschuh.dev/sdlc/orchestrator-session/v1';
/** The path of the committed team policy file, relative to the repository root. */
export const COMMITTED_CONFIG_PATH = '.sdlc/config.json';
/** The layers in precedence order, lowest first. */
export const LAYER_NAMES = ['defaults', 'user', 'user-repository', 'repository', 'environment', 'flags'];

export const MODEL_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'];
/** The keys the CLI reads. */
export const CLI_KEYS = ['repositoryRoot', 'schemaRegistryRoot', 'repositories'];
export const CAPS_KEYS = ['planner', 'strategyReviewer', 'implementer', 'reviewer', 'scopeRequestReviewer', 'requestAcceptor', 'integratorPerTarget', 'rebaser'];
export const URGENT_CAPS_KEYS = ['planner', 'strategyReviewer', 'implementer', 'reviewer', 'scopeRequestReviewer'];
export const PLANNER_KEYS = ['model', 'upgradeModel', 'upgradeAfterFailedRounds'];
/** The keys of the orchestrator configuration. */
export const ORCHESTRATOR_KEYS = [
  'caps', 'urgentCaps', 'planner', 'advisor', 'stewardEvery', 'stabilityImproverEvery', 'reviewRounds', 'strategyRounds', 'staleLock', 'gates',
  'worktreePreparation', 'testRunners', 'gateConcurrency', 'commitTrailer', 'acceptance', 'scoring', 'sdlcSourceRepository', 'modelPolicy', 'modelFunction',
];
/** The members of `modelFunction` (WI-0332): the budget, in milliseconds, of a model-policy function and the upper bound of every budget. */
export const MODEL_FUNCTION_KEYS = ['timeoutMs', 'maxTimeoutMs'];
/** Every key a layer may set. */
export const ALL_KEYS = [...CLI_KEYS, ...ORCHESTRATOR_KEYS];
/**
 * The values of `staleLock` (WI-0324): `needs-user` asks the user about every stale lock; `release-integrator-when-clean`
 * has the dispatcher release an integrator lock whose holder is gone when the main checkout shows no unfinished integration.
 */
export const STALE_LOCK_VALUES = ['needs-user', 'release-integrator-when-clean'];
/** The team policy keys: the only keys the committed .sdlc/config.json may set. Every other key is machine-scope. */
export const POLICY_KEYS = ['gates', 'reviewRounds', 'strategyRounds', 'stewardEvery', 'stabilityImproverEvery', 'staleLock', 'acceptance', 'scoring', 'modelPolicy', 'worktreePreparation', 'testRunners'];

const REPOSITORY_LOCATING_VARIABLES = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR',
  'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE'];

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defineMember(target, key, value) {
  Object.defineProperty(target, key, { configurable: true, enumerable: true, value, writable: true });
}

/**
 * The one merge: `override` over `base`. Objects merge member by member; arrays and every other value replace the
 * value of `base`. Members that are `undefined` are skipped. Neither argument is changed.
 */
export function mergeConfigurations(base, override) {
  const result = structuredClone(base);
  if (!isObject(override)) return result;
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    defineMember(result, key, isObject(value) && isObject(result[key]) ? mergeConfigurations(result[key], value) : structuredClone(value));
  }
  return result;
}

/** A value of a JSON document without its `undefined` members. */
function plain(value) {
  return JSON.parse(JSON.stringify(value ?? {}));
}

/**
 * The problems of `config` as the orchestrator configuration (every key of ORCHESTRATOR_KEYS set and valid) and the
 * CLI keys (`repositoryRoot`, `schemaRegistryRoot` and `repositories`, when set) need them. The accepted keys are
 * the lists of this module, so the shipped defaults are checked by them and do not define them.
 *
 * `sdlcSourceRepository` (WI-0286) is checked only where it is used: with `sourceRepository` true (`sdlc config show`,
 * `filing-target`, the agent guard's steward rule and `isSdlcRepository`) it must be null or an absolute path without
 * parent traversal. Without it any value is accepted, so a bad value in a user file never fails the commands the Git
 * hooks run (`sdlc work-item list`, `sdlc work-item validate`).
 */
export function validateConfig(config, { sourceRepository = false } = {}) {
  const errors = [];
  const positive = (value) => Number.isInteger(value) && value >= 1;
  for (const key of Object.keys(config)) if (!ALL_KEYS.includes(key)) errors.push(`unknown key "${key}"`);
  for (const key of Object.keys(config.caps ?? {})) if (!CAPS_KEYS.includes(key)) errors.push(`unknown key "caps.${key}"`);
  for (const key of Object.keys(config.planner ?? {})) if (!PLANNER_KEYS.includes(key)) errors.push(`unknown key "planner.${key}"`);
  for (const role of CAPS_KEYS) {
    if (!positive(config.caps?.[role])) errors.push(`caps.${role} must be an integer of at least 1`);
  }
  if (config.caps?.integratorPerTarget !== 1) errors.push('caps.integratorPerTarget must be 1: one integrator per merge target is an invariant');
  // urgentCaps: a missing map or role means the default; a role present must be an integer of at least 0.
  if (config.urgentCaps !== undefined && !isObject(config.urgentCaps)) errors.push('urgentCaps must be an object of integers per role');
  for (const key of Object.keys(isObject(config.urgentCaps) ? config.urgentCaps : {})) {
    if (key === 'integrator') errors.push('urgentCaps.integrator is not allowed: the integrator has no urgent cap');
    else if (!URGENT_CAPS_KEYS.includes(key)) errors.push(`unknown key "urgentCaps.${key}"`);
    else if (!(Number.isInteger(config.urgentCaps[key]) && config.urgentCaps[key] >= 0)) errors.push(`urgentCaps.${key} must be an integer of at least 0`);
  }
  for (const key of ['model', 'upgradeModel']) {
    if (!MODEL_ALIASES.includes(config.planner?.[key])) errors.push(`planner.${key} must be one of ${MODEL_ALIASES.join(', ')}`);
  }
  if (!positive(config.planner?.upgradeAfterFailedRounds)) errors.push('planner.upgradeAfterFailedRounds must be an integer of at least 1');
  if (config.advisor !== 'off' && (typeof config.advisor !== 'string' || config.advisor.length === 0)) errors.push('advisor must be a model alias, a model id, or "off"');
  for (const key of ['stewardEvery', 'stabilityImproverEvery', 'reviewRounds', 'strategyRounds', 'gateConcurrency']) {
    if (!positive(config[key])) errors.push(`${key} must be an integer of at least 1`);
  }
  if (!STALE_LOCK_VALUES.includes(config.staleLock)) errors.push(`staleLock must be one of ${STALE_LOCK_VALUES.map((value) => `"${value}"`).join(', ')}`);
  if (!Array.isArray(config.gates) || config.gates.some((gate) => typeof gate !== 'string' || gate.length === 0)) errors.push('gates must be an array of command strings');
  if (!Array.isArray(config.worktreePreparation) || config.worktreePreparation.some((command) => typeof command !== 'string' || command.length === 0)) errors.push('worktreePreparation must be an array of command strings');
  if (!Array.isArray(config.testRunners) || config.testRunners.some((runner) => typeof runner !== 'string' || runner.length === 0)) errors.push('testRunners must be an array of runner names');
  if (typeof config.commitTrailer !== 'string') errors.push('commitTrailer must be a string');
  if (config.acceptance !== 'on' && config.acceptance !== 'off') errors.push('acceptance must be "on" or "off"');
  if (config.scoring !== 'on' && config.scoring !== 'off') errors.push('scoring must be "on" or "off"');
  // modelPolicy (WI-0332): a path of a model-policy file, or null for no setting; a missing key is the default, null.
  if (config.modelPolicy !== undefined && config.modelPolicy !== null && (typeof config.modelPolicy !== 'string' || config.modelPolicy.length === 0)) {
    errors.push('modelPolicy must be a non-empty path string, or null');
  }
  // modelFunction (WI-0332): the budget of a model-policy function and its upper bound, integers of at least 1, `timeoutMs` not above `maxTimeoutMs`.
  if (config.modelFunction !== undefined) {
    if (!isObject(config.modelFunction)) errors.push('modelFunction must be an object with timeoutMs and maxTimeoutMs');
    else {
      for (const key of Object.keys(config.modelFunction)) if (!MODEL_FUNCTION_KEYS.includes(key)) errors.push(`unknown key "modelFunction.${key}"`);
      for (const key of MODEL_FUNCTION_KEYS) {
        if (config.modelFunction[key] !== undefined && !positive(config.modelFunction[key])) errors.push(`modelFunction.${key} must be an integer of at least 1`);
      }
      if (positive(config.modelFunction.timeoutMs) && positive(config.modelFunction.maxTimeoutMs) && config.modelFunction.timeoutMs > config.modelFunction.maxTimeoutMs) {
        errors.push('modelFunction.timeoutMs must not be above modelFunction.maxTimeoutMs');
      }
    }
  }
  const configPath = (value) => typeof value === 'string' && value.startsWith('/') && !value.split('/').includes('..');
  if (sourceRepository && config.sdlcSourceRepository !== undefined && config.sdlcSourceRepository !== null && !configPath(config.sdlcSourceRepository)) {
    errors.push('sdlcSourceRepository must be an absolute path without parent traversal, or null.');
  }
  for (const key of ['repositoryRoot', 'schemaRegistryRoot']) {
    if (config[key] !== undefined && !configPath(config[key])) errors.push(`${key} must be an absolute path without parent traversal.`);
  }
  if (config.repositories !== undefined) {
    if (!isObject(config.repositories)) errors.push('repositories must be an object mapping names to absolute paths.');
    else {
      for (const [name, path] of Object.entries(config.repositories)) {
        if (name.length === 0) errors.push('repositories must not contain an empty name.');
        else if (!configPath(path)) errors.push(`repositories.${name} must be an absolute path without parent traversal.`);
      }
    }
  }
  return errors;
}

/** The sdlc home: SDLC_HOME when it is set and not empty, otherwise `<home directory>/.sdlc`. */
export function sdlcHome(environment = process.env, homeDirectory = homedir()) {
  const configured = environment.SDLC_HOME;
  return resolve(configured !== undefined && configured !== '' ? configured : join(homeDirectory, '.sdlc'));
}

/** The per-user repository file for a repository identity `{ id, slug }`: `<home>/repositories/<slug>-<id8>/config.json`. */
export function userRepositoryFile(home, identity) {
  return join(home, 'repositories', `${identity.slug}-${identity.id.slice(0, 8)}`, 'config.json');
}

/** The shipped defaults of `sdlcRoot` (config/defaults.json) without `schema`; throws an Error naming the file when they cannot be read. */
export function loadDefaults(sdlcRoot) {
  const path = join(sdlcRoot, 'config', 'defaults.json');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`${path} is missing: the shipped configuration defaults are not installed; reinstall sdlc`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (!isObject(value)) throw new Error(`${path} does not hold a JSON object`);
  const { schema: _schema, ...defaults } = value;
  return defaults;
}

function gitEnvironment() {
  const environment = { ...process.env };
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name];
  environment.GIT_NO_LAZY_FETCH = '1';
  return environment;
}

function readGit(directory, args) {
  try {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: gitEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

/** The primary branch of the repository at `root`: master when refs/heads/master exists, otherwise main; undefined when neither does. */
export function primaryBranchOf(root) {
  for (const branch of ['master', 'main']) {
    if (readGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== undefined) return branch;
  }
  return undefined;
}

/**
 * The committed policy file of the repository containing `start`, read with read-only Git commands from the
 * committed tree of the primary branch, never from a working tree or the index: the same for the main checkout and
 * every linked worktree. Returns { branch, location, text } (`text` undefined when the file is not committed);
 * undefined when `start` is in no repository with a primary branch.
 */
export function readCommittedFile(start) {
  const branch = primaryBranchOf(start);
  if (branch === undefined) return undefined;
  const location = `${branch}:${COMMITTED_CONFIG_PATH}`;
  const listed = readGit(start, ['ls-tree', '--name-only', '-z', `refs/heads/${branch}`, '--', COMMITTED_CONFIG_PATH]);
  if (listed === undefined || !listed.split('\0').includes(COMMITTED_CONFIG_PATH)) return { branch, location, text: undefined };
  return { branch, location, text: readGit(start, ['cat-file', 'blob', `refs/heads/${branch}:${COMMITTED_CONFIG_PATH}`]) };
}

/**
 * The identity ({ id, slug }) of the repository containing `path`, from dist/core/repository-identity.js of
 * `sdlcRoot`, loaded on first use (`require` of an ES module is synchronous). Throws an Error saying to run `yarn build`
 * when the module is missing or older than this script, and the identity function's own error otherwise.
 */
export function readIdentitySync(path, sdlcRoot) {
  const module = join(sdlcRoot, 'dist', 'core', 'repository-identity.js');
  const build = 'run `yarn build` in the sdlc checkout (the per-user repository file is named from the repository identity)';
  if (!existsSync(module)) throw new Error(`${module} is missing; ${build}`);
  const { repositoryIdentitySync } = createRequire(import.meta.url)(module);
  if (typeof repositoryIdentitySync !== 'function') throw new Error(`${module} is out of date; ${build}`);
  const { id, slug } = repositoryIdentitySync(resolve(path));
  return { id, slug };
}

/** The JSON pointer of `segments` (RFC 6901 escaping). */
function pointer(segments) {
  return segments.map((segment) => `/${segment.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/** Every value of `config` as [pointer segments, value]: objects by member, arrays and scalars whole, an empty object as a value. */
function leaves(config, segments = []) {
  if (isObject(config) && Object.keys(config).length > 0) return Object.entries(config).flatMap(([key, value]) => leaves(value, [...segments, key]));
  return [[segments, config]];
}

function sets(content, segments) {
  let current = content;
  for (const segment of segments) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) return false;
    current = current[segment];
  }
  return true;
}

/** The layer of each value of `config` by JSON pointer: the highest of `layers` ({ layer, content }, lowest first) that sets it. */
export function originsOf(config, layers) {
  const origins = {};
  for (const [segments] of leaves(config)) {
    const owner = [...layers].reverse().find(({ content }) => sets(content, segments));
    origins[pointer(segments)] = owner?.layer ?? 'defaults';
  }
  return origins;
}

function problem(layer, location, message) {
  return { layer, location, message };
}

/** The JSON object of the layer file `location`; with `strict` a symbolic link is refused instead of followed. */
function readJsonLayer(layer, location, strict = false) {
  let info;
  try {
    info = strict ? lstatSync(location) : statSync(location);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { present: false };
    return { present: true, problem: problem(layer, location, 'could not be inspected') };
  }
  if (info.isSymbolicLink()) return { present: true, problem: problem(layer, location, 'must not be a symbolic link') };
  if (!info.isFile()) return { present: true, problem: problem(layer, location, 'must be a regular file') };
  let text;
  try {
    text = readFileSync(location, 'utf8');
  } catch {
    return { present: true, problem: problem(layer, location, 'could not be read') };
  }
  return parseLayer(layer, location, text);
}

function parseLayer(layer, location, text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { present: true, problem: problem(layer, location, 'is not valid JSON') };
  }
  if (!isObject(value)) return { present: true, problem: problem(layer, location, 'does not hold a JSON object') };
  return { present: true, value };
}

/** The directory `SDLC_CONFIG` names, checked as the earlier CLI code checked it: absolute, a real directory, no symbolic link. */
function readEnvironmentLayer(environment) {
  const root = environment.SDLC_CONFIG;
  if (root === undefined) return { location: null, present: false };
  if (!isAbsolute(root)) return { location: root, present: true, problem: problem('environment', root, 'SDLC_CONFIG root must be an absolute path.') };
  const directory = resolve(root);
  const location = join(directory, 'config.json');
  let info;
  try {
    info = lstatSync(directory);
  } catch {
    return { location, present: true, problem: problem('environment', directory, 'Configuration environment root could not be inspected.') };
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return { location, present: true, problem: problem('environment', directory, 'Configuration environment root must be a real directory.') };
  return { location, ...readJsonLayer('environment', location, true) };
}

/** The attribution of each problem of `final` to the lowest step from which on every merged result has it. */
function attribute(steps, found) {
  const final = found.at(-1);
  return final.map((message) => {
    let index = steps.length - 1;
    while (index > 0 && found[index - 1].includes(message)) index -= 1;
    return { step: steps[index], message };
  });
}

/**
 * Resolves the configuration: every layer that exists, merged in the order of LAYER_NAMES, validated, with the
 * layer of each value. Never throws for the content of a layer and writes nothing.
 *
 * options:
 *   sdlcRoot      the sdlc checkout or bundle (required): its config/defaults.json is the lowest layer
 *   repository    a path inside the repository to resolve for (optional): enables the user-repository and
 *                 repository layers
 *   environment   the environment (default process.env): SDLC_HOME and SDLC_CONFIG
 *   homeDirectory the home directory (default os.homedir())
 *   flags         the launch options, as the `flags` layer
 *   committed     whether to read the committed layer (default true); the CLI commands that use no orchestrator key
 *                 pass false
 *   identity      a synchronous function, a path to { id, slug } (default readIdentitySync); called only when the
 *                 repository file is needed
 *   locations     true to find the repository identity even when <sdlc home>/repositories does not exist, so the
 *                 location of the user-repository layer is reported
 *   sourceRepository  true to check `sdlcSourceRepository` (null or an absolute path), as validateConfig does
 *
 * Returns { config, layers, origins, problems, file }: `layers` lists every layer in order as { layer, location,
 * present }, `problems` is a list of strings (each naming the file and the key), `file` is the location of the layer
 * that introduced the first problem; `config` and `origins` are absent when there is a problem.
 */
export function resolveConfiguration(options) {
  const environment = options.environment ?? process.env;
  const layers = [];
  const contents = [];
  const problems = [];
  const failed = [];
  const note = (found) => { problems.push(found); failed.push(found); };
  let defaults;
  const layerStatus = (layer, location, present) => layers.push({ layer, location, present });

  // defaults
  const defaultsLocation = join(options.sdlcRoot, 'config', 'defaults.json');
  const shipped = readJsonLayer('defaults', defaultsLocation);
  layerStatus('defaults', defaultsLocation, shipped.present);
  if (!shipped.present) note(problem('defaults', defaultsLocation, 'is missing: the shipped configuration defaults are not installed; reinstall sdlc'));
  else if (shipped.problem) note(shipped.problem);
  else defaults = shipped.value;

  if (options.homeDirectory !== undefined && !isAbsolute(options.homeDirectory)) {
    note(problem('user', null, 'homeDirectory must be an absolute path.'));
  }
  const home = sdlcHome(environment, options.homeDirectory !== undefined && isAbsolute(options.homeDirectory) ? options.homeDirectory : homedir());

  // user
  const userLocation = join(home, 'config.json');
  const user = readJsonLayer('user', userLocation);
  layerStatus('user', userLocation, user.present);
  if (user.problem) note(user.problem);

  // user-repository
  let repositoryLocation = null;
  let userRepository = { present: false };
  if (options.repository !== undefined) {
    const wanted = options.locations === true || existsSync(join(home, 'repositories'));
    if (wanted) {
      try {
        const identity = (options.identity ?? ((path) => readIdentitySync(path, options.sdlcRoot)))(options.repository);
        repositoryLocation = userRepositoryFile(home, identity);
        userRepository = readJsonLayer('user-repository', repositoryLocation);
        if (userRepository.problem) note(userRepository.problem);
      } catch (error) {
        note(problem('user-repository', `${home}/repositories`, `the repository identity could not be determined: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  }
  layerStatus('user-repository', repositoryLocation, userRepository.present);

  // repository (committed)
  let committedLocation = null;
  let committedValue;
  let committedPresent = false;
  if (options.repository !== undefined && options.committed !== false) {
    const committed = readCommittedFile(options.repository);
    if (committed !== undefined) {
      committedLocation = committed.location;
      if (committed.text !== undefined) {
        committedPresent = true;
        const parsed = parseLayer('repository', committed.location, committed.text);
        if (parsed.problem) note(parsed.problem);
        else {
          committedValue = parsed.value;
          for (const key of Object.keys(parsed.value)) {
            if (key === 'schema' || POLICY_KEYS.includes(key)) continue;
            const reason = ALL_KEYS.includes(key)
              ? `"${key}" is a machine-scope key and is not accepted in the committed ${COMMITTED_CONFIG_PATH}, which holds the team policy keys only (${POLICY_KEYS.join(', ')}); set it in the per-user repository file ${repositoryLocation ?? '<sdlc home>/repositories/<slug>-<id8>/config.json'}`
              : `unknown key "${key}"; the committed ${COMMITTED_CONFIG_PATH} holds the team policy keys only (${POLICY_KEYS.join(', ')})`;
            note(problem('repository', committed.location, reason));
          }
        }
      }
    }
  }
  layerStatus('repository', committedLocation, committedPresent);

  // environment
  const environmentLayer = readEnvironmentLayer(environment);
  layerStatus('environment', environmentLayer.location, environmentLayer.present);
  if (environmentLayer.problem) note(environmentLayer.problem);

  // flags
  const hasFlags = options.flags !== undefined;
  const flagValues = hasFlags ? plain(options.flags) : {};
  const flagsGiven = leaves(flagValues).some(([segments, value]) => segments.length > 0 && !(isObject(value) && Object.keys(value).length === 0));
  if (hasFlags) layerStatus('flags', null, flagsGiven);

  for (const [layer, found] of [['defaults', shipped], ['user', user], ['user-repository', userRepository], ['environment', environmentLayer]]) {
    const value = found.value;
    if (value === undefined) continue;
    if (value.schema !== undefined && value.schema !== CONFIG_SCHEMA_V1 && value.schema !== CONFIG_SCHEMA_V2) {
      const location = layers.find((entry) => entry.layer === layer)?.location;
      note(problem(layer, location, `schema must be ${CONFIG_SCHEMA_V2} or ${CONFIG_SCHEMA_V1}`));
    }
  }
  if (committedValue !== undefined && committedValue.schema !== undefined && committedValue.schema !== CONFIG_SCHEMA_V1 && committedValue.schema !== CONFIG_SCHEMA_V2) {
    note(problem('repository', committedLocation, `schema must be ${CONFIG_SCHEMA_V2} or ${CONFIG_SCHEMA_V1}`));
  }

  const report = (extra = {}) => ({ layers, problems: problems.map(format), file: failed[0]?.location, ...extra });
  if (failed.length > 0 || defaults === undefined) return report();

  const withoutSchema = (value) => {
    const { schema: _schema, ...rest } = value;
    return rest;
  };
  const steps = [{ layer: 'defaults', location: defaultsLocation, content: withoutSchema(defaults) }];
  for (const [layer, found, location] of [['user', user, userLocation], ['user-repository', userRepository, repositoryLocation], ['repository', { value: committedValue }, committedLocation], ['environment', environmentLayer, environmentLayer.location]]) {
    if (found.value !== undefined) steps.push({ layer, location, content: withoutSchema(found.value) });
  }
  if (hasFlags) steps.push({ layer: 'flags', location: null, content: flagValues });

  let merged = {};
  const found = steps.map(({ content }) => {
    merged = mergeConfigurations(merged, content);
    return validateConfig(merged, { sourceRepository: options.sourceRepository === true });
  });
  if (found.at(-1).length > 0) {
    const attributed = attribute(steps, found);
    const label = (step) => step.location ?? 'the launch options';
    return {
      layers,
      problems: attributed.map(({ step, message }) => `${label(step)}: ${message}`),
      file: attributed.map(({ step }) => label(step))[0],
    };
  }
  return { config: merged, layers, origins: originsOf(merged, steps), problems: [], file: undefined };
}

function format({ location, message }) {
  return location === undefined || location === null ? message : `${location}: ${message}`;
}
