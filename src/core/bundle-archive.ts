import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { BUNDLE_MANIFEST, installBundle, makeWritable, resolveBundleHome, verifyBundleDirectory, type BundleInstallResult } from './bundle-install.js';
import { DiscoveryError } from './discovery.js';
import { isBundleId } from './repository-binding.js';

/** `sdlc bundle pack` and the archive form of `sdlc bundle install` (WI-0289). See README.md, section "Bundle install and list". */

export const BUNDLE_PACK_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-bundle-pack/v1';

const BLOCK = 512;
/** The most a ustar header holds: 155 bytes of prefix, a slash and 100 bytes of name. */
const MAX_NAME_BYTES = 255;
/** The largest file size an 11-digit octal field holds. */
const MAX_FILE_BYTES = 0o77777777777;
/** A bound on the decompressed size of an archive, so that a small archive cannot exhaust memory. */
const MAX_TAR_BYTES = 2 * 1024 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/u;
const NUL = '\u0000';

export interface PackResult {
  readonly schema: typeof BUNDLE_PACK_SCHEMA;
  readonly id: string;
  /** The absolute path of the archive. */
  readonly archive: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ArchiveMember {
  /** The relative name, `/`-separated, without a trailing slash. */
  readonly name: string;
  readonly kind: 'directory' | 'file';
  /** `0o755` for a directory and an executable file, `0o644` for another file. */
  readonly mode: number;
  readonly content: Buffer;
}

export interface ArchiveInstallOptions {
  /** The home to install into; defaults to {@link resolveBundleHome}. */
  readonly home?: string;
  /** The sha256 of the archive file: 64 lowercase hex characters, required unless `printId`. */
  readonly expectHash?: string;
  /** Check the archive as the install does, return its bundle id and install nothing. */
  readonly printId?: boolean;
}

export type ArchiveInstallResult =
  | ({ readonly printed?: undefined } & BundleInstallResult)
  | { readonly printed: true; readonly id: string };

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

// ---------------------------------------------------------------------------------------------------------------
// Writing

function octal(value: number, length: number): Buffer {
  const field = Buffer.alloc(length);
  field.write(`${value.toString(8).padStart(length - 1, '0')}${NUL}`, 'latin1');
  return field;
}

/** The ustar `prefix` and `name` of a relative name, or undefined when the name is longer than ustar holds. */
function splitName(name: string): { readonly prefix: string; readonly name: string } | undefined {
  const bytes = Buffer.byteLength(name);
  if (bytes <= 100) return { prefix: '', name };
  if (bytes > MAX_NAME_BYTES) return undefined;
  for (let index = name.lastIndexOf('/'); index > 0; index = name.lastIndexOf('/', index - 1)) {
    const prefix = name.slice(0, index);
    const rest = name.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { prefix, name: rest };
  }
  return undefined;
}

function header(name: string, kind: ArchiveMember['kind'], mode: number, size: number): Buffer {
  const parts = splitName(name);
  if (parts === undefined) throw new DiscoveryError(`${JSON.stringify(name)} is longer than the 255 bytes that a ustar archive holds, so the bundle cannot be packed.`);
  const block = Buffer.alloc(BLOCK);
  block.write(parts.name, 0, 'utf8');
  octal(mode, 8).copy(block, 100);
  octal(0, 8).copy(block, 108);
  octal(0, 8).copy(block, 116);
  octal(size, 12).copy(block, 124);
  octal(0, 12).copy(block, 136);
  block.fill(0x20, 148, 156);
  block.write(kind === 'directory' ? '5' : '0', 156, 'latin1');
  block.write(`ustar${NUL}`, 257, 'latin1');
  block.write('00', 263, 'latin1');
  block.write(parts.prefix, 345, 'utf8');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}${NUL} `, 148, 'latin1');
  return block;
}

function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/** Append the members below `directory` (relative name `prefix`) in byte order of their names. Symbolic links are skipped, never followed. */
async function collect(directory: string, prefix: string, parts: Buffer[]): Promise<void> {
  const names = (await readdir(join(directory, prefix))).sort(compareBytes);
  for (const entry of names) {
    const relative = prefix === '' ? entry : `${prefix}/${entry}`;
    const path = join(directory, relative);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      parts.push(header(relative, 'directory', 0o755, 0));
      await collect(directory, relative, parts);
    } else if (stat.isFile()) {
      if (stat.size > MAX_FILE_BYTES) throw new DiscoveryError(`${relative} is larger than a ustar archive holds, so the bundle cannot be packed.`);
      const content = await readFile(path);
      parts.push(header(relative, 'file', (stat.mode & 0o111) !== 0 ? 0o755 : 0o644, content.length));
      if (content.length > 0) parts.push(content, Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK));
    } else throw new DiscoveryError(`${relative} is neither a regular file, a directory nor a symbolic link, so the bundle cannot be packed.`);
  }
}

/**
 * Write the installed bundle `<home>/<id>` as a gzip-compressed ustar archive. The bundle is verified against its manifest
 * first; an id that is not installed, or a bundle that fails the verification, writes nothing. The archive holds directories and
 * regular files, in byte order of their names, with names relative to the bundle root, mode 755 for an executable file and
 * 644 for another, and no owner, time or link, so the same bundle always gives the same archive. Symbolic links are not archived and
 * never followed. The archive is written to a temporary file next to `out` and renamed, so a failure leaves no archive.
 */
export async function packBundle(id: string, out: string, options: { readonly home?: string } = {}): Promise<PackResult> {
  if (!isBundleId(id)) throw new DiscoveryError(`${JSON.stringify(id)} is not a bundle id (<semVer>-<12 lowercase hex characters>, without "/" or ".."); list the installed bundles with: sdlc bundle list`);
  const home = options.home ?? resolveBundleHome();
  const directory = join(home, id);
  const stat = await lstat(directory).catch(() => undefined);
  if (stat === undefined || !stat.isDirectory()) throw new DiscoveryError(`bundle ${id} is not installed in ${home}; list the installed bundles with: sdlc bundle list`);
  const verified = await verifyBundleDirectory(directory);
  if (verified.findings.length > 0 || verified.id !== id) {
    const findings = verified.findings.length > 0 ? verified.findings : [`the installed directory holds the bundle ${verified.id}`];
    throw new DiscoveryError(`bundle ${id}: ${findings[0]}${findings.length > 1 ? ` (and ${findings.length - 1} more)` : ''}`);
  }
  const parts: Buffer[] = [];
  await collect(directory, '', parts);
  parts.push(Buffer.alloc(2 * BLOCK));
  const bytes = gzipSync(Buffer.concat(parts));
  const archive = resolve(out);
  const temporary = `${archive}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, archive);
  } catch (error) {
    await rm(temporary, { force: true });
    throw new DiscoveryError(`Cannot write the archive ${archive}: ${reason(error)}`);
  }
  return { schema: BUNDLE_PACK_SCHEMA, id, archive, sizeBytes: bytes.length, sha256: sha256(bytes) };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

function text(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

/** An octal number field; undefined when it holds anything else (a base-256 size included). */
function octalField(field: Buffer): number | undefined {
  const value = text(field).trim();
  return /^[0-7]+$/u.test(value) ? parseInt(value, 8) : undefined;
}

/** A relative name is `/`-separated, within the length ustar holds, and has no empty, `.` or `..` segment, no backslash and no NUL. */
function nameProblem(name: string): string | undefined {
  if (name.length === 0) return 'it has an empty name';
  if (name.startsWith('/')) return 'its name is absolute';
  if (name.includes('\\') || name.includes(NUL)) return 'its name holds a backslash or a NUL';
  if (name.split('/').some((part) => part === '..')) return 'its name has a ".." segment';
  if (name.split('/').some((part) => part === '' || part === '.')) return 'its name has an empty or "." segment';
  return undefined;
}

const SPECIAL_KINDS: Readonly<Record<string, string>> = {
  '1': 'a hard link',
  '2': 'a symbolic link',
  '3': 'a character device',
  '4': 'a block device',
  '6': 'a FIFO',
  '7': 'a contiguous file',
  x: 'a pax extension header',
  g: 'a pax global header',
  L: 'a GNU long name',
  K: 'a GNU long link name',
};

/**
 * Decompress and parse an archive without writing anything, and reject it unless every member is a directory or a regular file
 * with a relative name that has no `..`, empty or `.` segment, no name repeats, and no member lies below a file. The first problem
 * is a one-line error that names the member.
 */
export function readArchive(bytes: Buffer, label = 'the archive'): ArchiveMember[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: MAX_TAR_BYTES });
  } catch (error) {
    throw new DiscoveryError(`${label} is not a gzip-compressed tar archive: ${reason(error)}`);
  }
  const members: ArchiveMember[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  let offset = 0;
  let ended = false;
  while (offset + BLOCK <= tar.length) {
    const block = tar.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    const prefix = text(block.subarray(345, 500));
    const rawName = `${prefix === '' ? '' : `${prefix}/`}${text(block.subarray(0, 100))}`;
    const shown = JSON.stringify(rawName);
    if (text(block.subarray(257, 263)) !== 'ustar' || block.subarray(263, 265).toString('latin1') !== '00') {
      throw new DiscoveryError(`${label} is not a ustar archive: the member ${shown} has no ustar header; write it with sdlc bundle pack.`);
    }
    let sum = 0;
    for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : block[index]!;
    if (octalField(block.subarray(148, 156)) !== sum) throw new DiscoveryError(`${label} is damaged: the member ${shown} has a wrong header checksum.`);
    const flag = block[156] === 0 ? '0' : String.fromCharCode(block[156]!);
    if (flag !== '0' && flag !== '5') {
      throw new DiscoveryError(`${label} holds the member ${shown}, ${SPECIAL_KINDS[flag] ?? `of the type ${JSON.stringify(flag)}`}, and only directories and regular files are allowed; nothing was installed.`);
    }
    const kind: ArchiveMember['kind'] = flag === '5' ? 'directory' : 'file';
    const name = kind === 'directory' ? rawName.replace(/\/$/u, '') : rawName;
    const problem = nameProblem(name);
    if (problem !== undefined) throw new DiscoveryError(`${label} holds the member ${shown}, but ${problem}; nothing was installed.`);
    if (Buffer.byteLength(name) > MAX_NAME_BYTES) throw new DiscoveryError(`${label} holds the member ${shown}, but its name is longer than ${MAX_NAME_BYTES} bytes; nothing was installed.`);
    const size = octalField(block.subarray(124, 136));
    if (size === undefined) throw new DiscoveryError(`${label} is damaged: the member ${shown} has an unreadable size.`);
    if (kind === 'directory' && size !== 0) throw new DiscoveryError(`${label} holds the directory ${shown} with data; nothing was installed.`);
    if (seen.has(name)) throw new DiscoveryError(`${label} holds the member ${shown} twice; nothing was installed.`);
    const segments = name.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const ancestor = segments.slice(0, length).join('/');
      if (files.has(ancestor)) throw new DiscoveryError(`${label} holds the member ${shown} below the file ${JSON.stringify(ancestor)}; nothing was installed.`);
    }
    offset += BLOCK;
    if (offset + size > tar.length) throw new DiscoveryError(`${label} is truncated: the member ${shown} runs past its end.`);
    const content = Buffer.from(tar.subarray(offset, offset + size));
    offset += Math.ceil(size / BLOCK) * BLOCK;
    const mode = (octalField(block.subarray(100, 108)) ?? 0) & 0o777;
    seen.add(name);
    if (kind === 'file') files.add(name);
    members.push({ name, kind, mode: kind === 'directory' || (mode & 0o111) !== 0 ? 0o755 : 0o644, content });
  }
  if (!ended) throw new DiscoveryError(`${label} is truncated: it has no end-of-archive marker.`);
  return members;
}

/** Write the members below `directory`, which exists and is empty. Every name was checked by {@link readArchive}; this checks again that none leaves the directory. */
async function extract(members: readonly ArchiveMember[], directory: string): Promise<void> {
  const root = resolve(directory);
  for (const member of members) {
    const target = resolve(root, ...member.name.split('/'));
    if (!target.startsWith(`${root}${sep}`)) throw new DiscoveryError(`the member ${JSON.stringify(member.name)} would leave the extraction directory; nothing was installed.`);
    if (member.kind === 'directory') {
      await mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    const handle = await open(target, 'wx', member.mode);
    try {
      await handle.writeFile(member.content);
    } finally {
      await handle.close();
    }
    await chmod(target, member.mode);
  }
}

async function removeDirectory(path: string): Promise<void> {
  try {
    await makeWritable(path);
    await rm(path, { recursive: true, force: true });
  } catch {
    // The directory is a temporary extraction; a leftover is harmless.
  }
}

/**
 * Install the bundle in the archive `file`, as {@link installBundle} installs a directory, or only check it. The archive file is
 * read once: its sha256 must equal `expectHash` (64 lowercase hex characters, required unless `printId`) before any member is
 * read, every member must be a directory or a regular file with a safe relative name, and the extracted bundle must verify
 * against its manifest. The members are extracted into a unique temporary directory outside the home, never into the home, and that
 * directory is removed whatever the outcome, so a refused archive creates nothing in the home and writes nothing outside it.
 * With `printId` nothing is installed and the id of the manifest is returned.
 */
export async function installArchive(file: string, options: ArchiveInstallOptions = {}): Promise<ArchiveInstallResult> {
  const { expectHash, printId = false } = options;
  if (expectHash === undefined && !printId) throw new DiscoveryError('--expect-hash is required with --archive: pass the sha256 of the archive file (64 lowercase hex characters), or --print-id to only print the bundle id.');
  if (expectHash !== undefined && !SHA256.test(expectHash)) throw new DiscoveryError(`--expect-hash must be the sha256 of the archive file, 64 lowercase hex characters: ${JSON.stringify(expectHash)}`);
  const path = resolve(file);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw new DiscoveryError(errorCode(error) === 'ENOENT' ? `The archive ${path} does not exist.` : `Cannot read the archive ${path}: ${reason(error)}`);
  }
  const actual = sha256(bytes);
  if (expectHash !== undefined && actual !== expectHash) throw new DiscoveryError(`The sha256 of ${path} is ${actual}, not the expected ${expectHash}; nothing was installed.`);
  const members = readArchive(bytes, `The archive ${path}`);
  const extraction = await mkdtemp(join(tmpdir(), 'sdlc-archive-'));
  try {
    await extract(members, extraction);
    if (printId) {
      const verified = await verifyBundleDirectory(extraction);
      if (verified.findings.length > 0 || verified.id === undefined) {
        throw new DiscoveryError(`The archive ${path}: ${verified.findings[0] ?? `${BUNDLE_MANIFEST} is missing`}${verified.findings.length > 1 ? ` (and ${verified.findings.length - 1} more)` : ''}`);
      }
      return { printed: true, id: verified.id };
    }
    return await installBundle(extraction, options.home === undefined ? {} : { home: options.home });
  } finally {
    await removeDirectory(extraction);
  }
}
