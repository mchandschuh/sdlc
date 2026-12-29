/**
 * WI-0326: the expected help of the root and of a command group. Their golden files hold the printed help with one
 * marker line where each block of command entries is, so no entry is stored twice and two work items that add or
 * reword different commands change different files. The entries are built here from the summary paragraph of the
 * golden file of each listed path, in a layout re-implemented in this module: it imports nothing from src/, so the
 * comparison with the printed help does not compare the renderer with itself.
 */
import { goldenFileName, usageBlockOf } from './cli-help-checks.js';

/** The line that stands for one block of entries in the golden file of the root or of a group. */
export const ENTRY_MARKER = '{{commands}}';

/** The longest line of a listing. */
const WIDTH = 120;
/** The root heading of the block that lists the commands no other block of the section table names. */
const REMAINDER_HEADING = 'Other:';

/** One titled block of the root help and the top-level commands it lists. */
export interface ListingSection {
  readonly title: string;
  readonly commands: readonly string[];
}

export interface ListingProblem {
  readonly path: string;
  readonly file: string;
  readonly rule: 'missing-golden-file' | 'no-summary-paragraph' | 'unlisted-path' | 'repeated-path' | 'unknown-section';
}

export interface ExpectedListing {
  /** The golden text with each marker line replaced by its entries. */
  readonly text: string;
  /** Empty when every listed path is listed once with its own summary. */
  readonly findings: readonly ListingProblem[];
}

/** The text of a golden file by name, or undefined when there is none. */
export type GoldenReader = (file: string) => Promise<string | undefined>;

/** The paths the help of `root` or of a group lists: the top-level paths, or every path below the group. */
export function listedBy(target: string, commandPaths: readonly string[], groups: readonly string[]): string[] {
  const all = [...commandPaths, ...groups];
  return all.filter((path) => (target === 'root' ? !path.includes(' ') : path.startsWith(`${target} `)));
}

/** The summary paragraph that follows the usage block of a help text, as one line. */
function summaryParagraph(text: string): string | undefined {
  const usage = usageBlockOf(text);
  if (usage === undefined) return undefined;
  const rest = text.slice(text.indexOf(usage) + usage.length).replace(/^\n+/u, '');
  const lines = rest.split('\n\n', 1)[0]!.split('\n').filter((line) => line.length > 0);
  // A section, such as `Options:` with its indented rows, is not a summary.
  if (lines.length === 0 || lines.some((line) => /^\s/u.test(line))) return undefined;
  return lines.join(' ');
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(/\s+/u).filter((part) => part.length > 0)) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/**
 * The expected help of a listing: `golden` with each marker line replaced by one entry for each path of its block, in
 * path order. The summary column is set by the longest `sdlc <path>` label of all listed paths, so the blocks of the
 * root share it. Without `sections` (a group) a block lists every path; with them (the root) the heading above the
 * marker names the block, and `Other:` lists the paths no section names. A defective path keeps its entry, with a
 * text no help prints in place of its summary, and is reported.
 */
export async function expectedListingHelp(
  golden: string,
  listed: readonly string[],
  readGolden: GoldenReader,
  sections?: readonly ListingSection[],
): Promise<ExpectedListing> {
  const paths = [...listed].sort((left, right) => left.localeCompare(right));
  const findings: ListingProblem[] = [];
  const summaries = new Map<string, string>();
  for (const path of paths) {
    const file = goldenFileName(path);
    const text = await readGolden(file);
    const summary = text === undefined ? undefined : summaryParagraph(text);
    const rule = text === undefined ? 'missing-golden-file' : 'no-summary-paragraph';
    if (summary === undefined) findings.push({ path, file, rule });
    summaries.set(path, summary ?? `{{${rule} ${file}}}`);
  }

  const labelWidth = Math.max(0, ...paths.map((path) => `sdlc ${path}`.length));
  const column = 2 + labelWidth + 2;
  const entry = (path: string): string[] => wrap(summaries.get(path)!, WIDTH - column)
    .map((line, index) => (index === 0 ? `  ${`sdlc ${path}`.padEnd(labelWidth)}  ${line}` : `${' '.repeat(column)}${line}`));

  const named = new Set((sections ?? []).flatMap((section) => section.commands));
  const times = new Map(paths.map((path) => [path, 0]));
  const lines: string[] = [];
  const source = golden.split('\n');
  for (const [index, line] of source.entries()) {
    if (line !== ENTRY_MARKER) {
      lines.push(line);
      continue;
    }
    let block = paths;
    if (sections !== undefined) {
      const heading = source[index - 1] ?? '';
      const section = sections.find((candidate) => `${candidate.title}:` === heading);
      if (section !== undefined) block = paths.filter((path) => section.commands.includes(path));
      else if (heading === REMAINDER_HEADING) block = paths.filter((path) => !named.has(path));
      else {
        findings.push({ path: heading, file: '', rule: 'unknown-section' });
        block = [];
      }
    }
    for (const path of block) {
      times.set(path, times.get(path)! + 1);
      lines.push(...entry(path));
    }
  }
  for (const [path, count] of times) {
    if (count !== 1) findings.push({ path, file: goldenFileName(path), rule: count === 0 ? 'unlisted-path' : 'repeated-path' });
  }
  return { text: lines.join('\n'), findings };
}
