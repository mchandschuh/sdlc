import { createHash } from 'node:crypto';

/**
 * The text replacements that put the final path of a bundle into its files, and their reverse (WI-0355). scripts/build-bundle.mjs
 * makes the same replacements when it builds; it is plain JavaScript that runs before a compile, so it keeps its own copy, and
 * a change to one is a change to the other. `bundle pack` undoes them and `bundle install` redoes them.
 */

/** Written from parts, as in the build script, so that no replacement ever finds them in a file of a bundle that holds this code. */
const PLACEHOLDER = ['{{', 'SDLC_HOME', '}}'].join('');
const HOME_DERIVATION = ['$(cd "$HOME/', '.claude/agents" && pwd -P)'].join('');
/** The directories whose text files carry the placeholder, and the one whose files carry the derivation. */
const PLACEHOLDER_DIRECTORIES = ['.claude/agents', '.claude/hooks', '.claude/scripts', 'scripts'];
const DERIVATION_DIRECTORIES = ['.claude/agents'];

/** A final path stands inside the shell commands of the agent definitions, so it may hold none of these characters. */
export const UNUSABLE_IN_FINAL_PATH = /["'`$\\\n\r]/u;

function under(path: string, directories: readonly string[]): boolean {
  return directories.some((directory) => path.startsWith(`${directory}/`));
}

function isTextFile(bytes: Buffer): boolean {
  return !bytes.includes(0) && Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

function replaceable(path: string, bytes: Buffer): boolean {
  return (under(path, PLACEHOLDER_DIRECTORIES) || under(path, DERIVATION_DIRECTORIES)) && isTextFile(bytes);
}

/** The bytes of the bundle file `path` as a build for `finalPath` ships them, from the bytes before the replacement. */
export function putFinalPath(path: string, bytes: Buffer, finalPath: string): Buffer {
  if (!replaceable(path, bytes)) return bytes;
  let text = bytes.toString('utf8');
  if (under(path, PLACEHOLDER_DIRECTORIES)) text = text.split(PLACEHOLDER).join(finalPath);
  if (under(path, DERIVATION_DIRECTORIES)) text = text.split(HOME_DERIVATION).join(`${finalPath}/.claude/agents`);
  return Buffer.from(text, 'utf8');
}

/**
 * The bytes of the file before the build put `finalPath` into it, proven by their digest `sha256`, or undefined when undoing
 * the replacement does not give them. In an agent definition `<finalPath>/.claude/agents` can stand for the derivation or for
 * the placeholder followed by `/.claude/agents`, so both readings are tried and the digest decides; a file that holds both
 * is not restored.
 */
export function removeFinalPath(path: string, bytes: Buffer, finalPath: string, sha256: string): Buffer | undefined {
  if (!replaceable(path, bytes)) return undefined;
  const shipped = bytes.toString('utf8');
  const readings = [shipped];
  if (under(path, DERIVATION_DIRECTORIES)) readings.unshift(shipped.split(`${finalPath}/.claude/agents`).join(HOME_DERIVATION));
  for (const reading of readings) {
    const restored = Buffer.from(under(path, PLACEHOLDER_DIRECTORIES) ? reading.split(finalPath).join(PLACEHOLDER) : reading, 'utf8');
    if (createHash('sha256').update(restored).digest('hex') === sha256) return restored;
  }
  return undefined;
}
