import { chmod, lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

// Helpers of tests/bundle-lifecycle/WI-0289.test.ts (WI-0289). The tar writer and reader below are the test's own: a
// minimal ustar implementation that can emit any member type and name, so a test can craft an unsafe archive, and that
// does not import the code under test (src/core/bundle-archive.ts).

export type MemberType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'character-device';

export interface TarMember {
  readonly name: string;
  readonly type: MemberType;
  /** The bytes of a file member. */
  readonly content?: Buffer;
  /** The permission bits; 0o644 for a file and 0o755 for a directory when absent. */
  readonly mode?: number;
  /** The target of a symbolic or hard link. */
  readonly linkname?: string;
}

const TYPE_FLAGS: Readonly<Record<MemberType, string>> = { file: '0', directory: '5', symlink: '2', hardlink: '1', 'character-device': '3' };
const BLOCK = 512;

function octal(value: number, length: number): Buffer {
  const field = Buffer.alloc(length);
  field.write(`${value.toString(8).padStart(length - 1, '0')}\0`, 'latin1');
  return field;
}

function header(member: TarMember): Buffer {
  const block = Buffer.alloc(BLOCK);
  const name = Buffer.from(member.type === 'directory' && !member.name.endsWith('/') ? `${member.name}/` : member.name, 'utf8');
  if (name.length > 100) throw new Error(`the test writer holds names up to 100 bytes: ${member.name}`);
  const size = member.type === 'file' ? (member.content?.length ?? 0) : 0;
  name.copy(block, 0);
  octal(member.mode ?? (member.type === 'directory' ? 0o755 : 0o644), 8).copy(block, 100);
  octal(0, 8).copy(block, 108);
  octal(0, 8).copy(block, 116);
  octal(size, 12).copy(block, 124);
  octal(0, 12).copy(block, 136);
  block.fill(0x20, 148, 156);
  block.write(TYPE_FLAGS[member.type], 156, 'latin1');
  if (member.linkname !== undefined) block.write(member.linkname, 157, 'utf8');
  block.write('ustar\0', 257, 'latin1');
  block.write('00', 263, 'latin1');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

/** The bytes of a gzip-compressed ustar archive that holds the members in the given order. */
export function writeTarGz(members: readonly TarMember[]): Buffer {
  const parts: Buffer[] = [];
  for (const member of members) {
    parts.push(header(member));
    if (member.type === 'file' && member.content !== undefined && member.content.length > 0) {
      parts.push(member.content, Buffer.alloc((BLOCK - (member.content.length % BLOCK)) % BLOCK));
    }
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return gzipSync(Buffer.concat(parts));
}

function text(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

/** The raw tar bytes of a gzip-compressed archive. */
export function gunzipArchive(bytes: Buffer): Buffer {
  return gunzipSync(bytes);
}

/** Every member of a gzip-compressed ustar archive, in order, with the name joined from the prefix and name fields. */
export function readTarGz(bytes: Buffer): TarMember[] {
  const tar = gunzipSync(bytes);
  const members: TarMember[] = [];
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const block = tar.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    const prefix = text(block.subarray(345, 500));
    const name = `${prefix === '' ? '' : `${prefix}/`}${text(block.subarray(0, 100))}`;
    const flag = String.fromCharCode(block[156] === 0 ? 0x30 : block[156]!);
    const size = parseInt(text(block.subarray(124, 136)).trim() || '0', 8);
    const mode = parseInt(text(block.subarray(100, 108)).trim() || '0', 8);
    const type = (Object.entries(TYPE_FLAGS).find(([, value]) => value === flag)?.[0] ?? 'character-device') as MemberType;
    offset += BLOCK;
    const content = type === 'file' ? Buffer.from(tar.subarray(offset, offset + size)) : undefined;
    if (type === 'file') offset += Math.ceil(size / BLOCK) * BLOCK;
    members.push({
      name: type === 'directory' ? name.replace(/\/$/u, '') : name,
      type,
      mode,
      ...(content !== undefined ? { content } : {}),
      ...(type === 'symlink' || type === 'hardlink' ? { linkname: text(block.subarray(157, 257)) } : {}),
    });
  }
  return members;
}

/**
 * The members of a bundle directory as a correct archive would hold them: directories and regular files with names
 * relative to the directory, sorted; symbolic links are skipped. Written here, independently of the code under test.
 */
export async function bundleMembers(directory: string, prefix = ''): Promise<TarMember[]> {
  const members: TarMember[] = [];
  for (const entry of (await readdir(join(directory, prefix))).sort()) {
    const relative = prefix === '' ? entry : `${prefix}/${entry}`;
    const stat = await lstat(join(directory, relative));
    if (stat.isDirectory()) members.push({ name: relative, type: 'directory', mode: stat.mode & 0o777 }, ...(await bundleMembers(directory, relative)));
    else if (stat.isFile()) members.push({ name: relative, type: 'file', mode: stat.mode & 0o777, content: await readFile(join(directory, relative)) });
  }
  return members;
}

/** Make a file writable and replace its bytes. */
export async function overwriteFile(path: string, bytes: string): Promise<void> {
  await chmod(path, 0o644);
  await writeFile(path, bytes);
}
