import YAML from 'yaml';

/**
 * The `.docs/repository-guidelines.md` document format (WI-0263), defined in
 * .docs/work-item-request-acceptance/guidelines.md ("The form of the file") and documented, for its front matter, by
 * schemas/repository-guidelines/v1/repository-guidelines.schema.json. A guidelines document is:
 *
 * - a front matter (a first line `---`, a YAML mapping with exactly the keys `version`, `updated` and `owner`, and a
 *   closing `---` line);
 * - an optional level-one title and HTML comments anywhere, which are ignored;
 * - the level-two sections `## Vision` (with `### Now` and `### Direction`), `## Scope`, `## Bounds`,
 *   `## Constraints`, `## Roadmap` (with `### Now`, `### Next`, `### Later` and `### Not planned`), the optional
 *   `## Escalation areas` (WI-0272), which stands after `## Roadmap` and before `## Change log` when present, and
 *   `## Change log`, all present (the escalation areas optional) and in this order; and
 * - clauses: list items `- <ID>: <text>` whose identifier is `SCOPE-n`, `BOUND-n`, `CONSTRAINT-n`, `ROADMAP-n` or
 *   `ESCALATION-n`, each kind in its own section (Scope, Bounds, Constraints, one of the four Roadmap subsections, or
 *   Escalation areas), every identifier unique across the file. The text may continue on following lines. An
 *   escalation clause may give path globs as hints on a continuation line `Paths: <glob>, <glob>, ...`, which is not
 *   part of its text.
 *
 * The rules the owner keeps (a `version` that rises by one, retired identifiers, the form of change-log entries and
 * links) need history or judgement and are not checked here.
 */

/** The front matter of a valid guidelines document. */
export interface GuidelinesFrontMatter {
  readonly version: number;
  readonly updated: string;
  readonly owner: string;
}

export type GuidelinesClauseKind = 'scope' | 'bounds' | 'constraints' | 'roadmap' | 'escalation';
export type GuidelinesRoadmapSection = 'now' | 'next' | 'later' | 'notPlanned';

/** One clause: its identifier, its text after the colon (continuation lines joined with one space), and its line. */
export interface GuidelinesClause {
  readonly id: string;
  readonly text: string;
  /** The 1-based line of the document on which the clause starts. */
  readonly line: number;
}

/** An escalation clause (WI-0272): a clause with the globs of its `Paths:` continuation line, in order; empty without one. */
export interface GuidelinesEscalationClause extends GuidelinesClause {
  readonly paths: readonly string[];
}

export interface RepositoryGuidelines {
  /** The front matter; undefined when it breaks the rule. */
  readonly frontMatter: GuidelinesFrontMatter | undefined;
  /** The clauses that stand in their own section, by kind, in file order. */
  readonly clauses: Readonly<Record<Exclude<GuidelinesClauseKind, 'escalation'>, readonly GuidelinesClause[]>> & { readonly escalation: readonly GuidelinesEscalationClause[] };
  /** The roadmap clauses by subsection, in file order. */
  readonly roadmap: Readonly<Record<GuidelinesRoadmapSection, readonly GuidelinesClause[]>>;
  /** The text of the two Vision subsections (WI-0264): lines without HTML comments, trimmed; empty when there is none. */
  readonly vision: { readonly now: string; readonly direction: string };
  /** The text below `## Change log` (WI-0264): lines without HTML comments, trimmed; empty when there is none. */
  readonly changeLog: string;
  /** One string for each violation of the format; the document validates exactly when there is none. */
  readonly findings: readonly string[];
}

/** The front-matter keys, and the rule of `updated` and `owner` that the schema states with the same patterns. */
export const GUIDELINES_FRONT_MATTER_KEYS = ['version', 'updated', 'owner'] as const;
/** The rule of `updated` in the schema: a `YYYY-MM-DD` date with a month 01 to 12 and a day 01 to 31. */
export const GUIDELINES_UPDATED_PATTERN = /^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])$/u;
/** The rule of `owner` in the schema: a string with a non-whitespace character. */
export const GUIDELINES_OWNER_PATTERN = /\S/u;

const FRONT_MATTER_DELIMITER = '---';

interface SubsectionRule {
  readonly heading: string;
  readonly key: GuidelinesRoadmapSection | undefined;
}

interface SectionRule {
  readonly heading: string;
  readonly kind: GuidelinesClauseKind | undefined;
  /** The section may be absent; when present it stands in its place and once. */
  readonly optional?: true;
  readonly subsections: readonly SubsectionRule[];
}

const ROADMAP_SUBSECTIONS: readonly SubsectionRule[] = [
  { heading: 'Now', key: 'now' },
  { heading: 'Next', key: 'next' },
  { heading: 'Later', key: 'later' },
  { heading: 'Not planned', key: 'notPlanned' },
];

/** The level-two sections in the order the format requires. */
const SECTIONS: readonly SectionRule[] = [
  { heading: 'Vision', kind: undefined, subsections: [{ heading: 'Now', key: undefined }, { heading: 'Direction', key: undefined }] },
  { heading: 'Scope', kind: 'scope', subsections: [] },
  { heading: 'Bounds', kind: 'bounds', subsections: [] },
  { heading: 'Constraints', kind: 'constraints', subsections: [] },
  { heading: 'Roadmap', kind: 'roadmap', subsections: ROADMAP_SUBSECTIONS },
  { heading: 'Escalation areas', kind: 'escalation', subsections: [], optional: true },
  { heading: 'Change log', kind: undefined, subsections: [] },
];

/** The identifier prefix of each clause kind. */
const KIND_PREFIX: Readonly<Record<GuidelinesClauseKind, string>> = { scope: 'SCOPE', bounds: 'BOUND', constraints: 'CONSTRAINT', roadmap: 'ROADMAP', escalation: 'ESCALATION' };
const KIND_SECTION: Readonly<Record<GuidelinesClauseKind, string>> = { scope: 'Scope', bounds: 'Bounds', constraints: 'Constraints', roadmap: 'Roadmap', escalation: 'Escalation areas' };

const CLAUSE = /^(SCOPE|BOUND|CONSTRAINT|ROADMAP|ESCALATION)-([0-9]+):(?:\s+(.*))?$/su;
/** The continuation line of an escalation clause that lists its path globs. */
const PATHS_LINE = /^Paths:(?:\s+(.*))?$/u;
const LIST_ITEM = /^(?:[-*+]|[0-9]+[.)])(?:\s+(.*))?$/u;
const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*$/u;
const FENCE = /^ {0,3}(?:`{3,}|~{3,})/u;
const LINE_BREAK = /\r?\n/u;

const kindOfPrefix = (prefix: string): GuidelinesClauseKind => (Object.entries(KIND_PREFIX).find(([, value]) => value === prefix)![0] as GuidelinesClauseKind);

function describeFrontMatterValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  return value === undefined ? 'nothing' : JSON.stringify(value) ?? String(value);
}

/**
 * Check the front matter text (the YAML between the delimiters). Returns the front matter, or undefined with the
 * findings added: the same rule as the schema, one finding for each violation, each naming the key concerned.
 */
function checkFrontMatter(yamlText: string, findings: string[]): GuidelinesFrontMatter | undefined {
  const document = YAML.parseDocument(yamlText, { uniqueKeys: true });
  if (document.errors.length > 0) {
    findings.push(`Front matter is not valid YAML: ${document.errors[0]!.message.split('\n')[0]}`);
    return undefined;
  }
  const value: unknown = document.toJS();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    findings.push('Front matter must be a YAML mapping with the keys "version", "updated" and "owner".');
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const before = findings.length;
  for (const key of Object.keys(record)) {
    if (!(GUIDELINES_FRONT_MATTER_KEYS as readonly string[]).includes(key)) {
      findings.push(`Front matter has the key "${key}", which is not allowed; the keys are "version", "updated" and "owner" and no other.`);
    }
  }
  for (const key of GUIDELINES_FRONT_MATTER_KEYS) {
    if (!(key in record)) findings.push(`Front matter has no "${key}" key.`);
  }
  const { version, updated, owner } = record;
  if ('version' in record && !(typeof version === 'number' && Number.isInteger(version) && version >= 1)) {
    findings.push(`Front matter "version" must be a positive integer, not ${describeFrontMatterValue(version)}.`);
  }
  if ('updated' in record && !(typeof updated === 'string' && GUIDELINES_UPDATED_PATTERN.test(updated))) {
    findings.push(`Front matter "updated" must be a date of the form YYYY-MM-DD, not ${describeFrontMatterValue(updated)}.`);
  }
  if ('owner' in record && !(typeof owner === 'string' && GUIDELINES_OWNER_PATTERN.test(owner))) {
    findings.push(`Front matter "owner" must be a non-empty string, not ${describeFrontMatterValue(owner)}.`);
  }
  if (findings.length > before) return undefined;
  return { version: version as number, updated: updated as string, owner: owner as string };
}

/** The lines of the document after its front matter, and where they start; the front matter is checked on the way. */
function splitFrontMatter(lines: readonly string[], findings: string[]): { frontMatter: GuidelinesFrontMatter | undefined; bodyStart: number } {
  if (lines[0] !== FRONT_MATTER_DELIMITER) {
    findings.push('Front matter is missing: the document must start with a line "---", the keys "version", "updated" and "owner", and a closing line "---".');
    return { frontMatter: undefined, bodyStart: 0 };
  }
  const end = lines.indexOf(FRONT_MATTER_DELIMITER, 1);
  if (end < 0) {
    findings.push('Front matter is not closed: it needs a closing line "---".');
    return { frontMatter: undefined, bodyStart: lines.length };
  }
  return { frontMatter: checkFrontMatter(lines.slice(1, end).join('\n'), findings), bodyStart: end + 1 };
}

interface BodyLine {
  /** The 1-based line number in the document. */
  readonly number: number;
  /** The text of the line without HTML comments; for a fenced line (see `fenced`) the line as written. */
  readonly text: string;
  /** The line is a fence delimiter or stands inside a fenced code block: it holds no heading and no list item. */
  readonly fenced?: true;
}

/** The content lines of the body: HTML comments (also across lines) are removed; fenced lines are marked `fenced`. */
function contentLines(lines: readonly string[], bodyStart: number): BodyLine[] {
  const result: BodyLine[] = [];
  let fenced = false;
  let comment = false;
  for (let index = bodyStart; index < lines.length; index += 1) {
    const raw = lines[index]!;
    if (!comment && FENCE.test(raw)) {
      fenced = !fenced;
      result.push({ number: index + 1, text: raw, fenced: true });
      continue;
    }
    if (fenced) {
      result.push({ number: index + 1, text: raw, fenced: true });
      continue;
    }
    let text = '';
    let rest = raw;
    while (rest.length > 0) {
      if (comment) {
        const close = rest.indexOf('-->');
        if (close < 0) { rest = ''; break; }
        comment = false;
        rest = rest.slice(close + 3);
      } else {
        const open = rest.indexOf('<!--');
        if (open < 0) { text += rest; rest = ''; break; }
        text += rest.slice(0, open);
        comment = true;
        rest = rest.slice(open + 4);
      }
    }
    // A line that held only a comment is blank content.
    result.push({ number: index + 1, text: text.trimEnd() });
  }
  return result;
}

interface Heading {
  readonly name: string;
  readonly line: number;
}

interface Item {
  readonly line: number;
  readonly section: string | undefined;
  readonly subsection: string | undefined;
  text: string;
  /** The first line's text and each continuation line, each trimmed (an escalation clause reads its `Paths:` line from them). */
  readonly parts: string[];
}

/** The order of the first occurrences of the named headings against the order the format requires. */
function checkOrder(found: readonly Heading[], required: readonly string[], describe: (name: string) => string, findings: string[]): void {
  let latest: Heading | undefined;
  for (const heading of found) {
    const index = required.indexOf(heading.name);
    if (latest !== undefined && index < required.indexOf(latest.name)) {
      findings.push(`${describe(heading.name)} (line ${heading.line}) must come before ${describe(latest.name)} (line ${latest.line}); the required order is ${required.map(describe).join(', ')}.`);
    } else latest = heading;
  }
}

/**
 * Read a guidelines document: the front matter, the clauses by kind, the roadmap by section, and one finding for each
 * violation of the format. Never throws: any text is a document, and a document that is not a guidelines file gets
 * findings.
 */
export function parseRepositoryGuidelines(source: string): RepositoryGuidelines {
  const findings: string[] = [];
  const lines = source.replace(/^﻿/u, '').split(LINE_BREAK);
  const { frontMatter, bodyStart } = splitFrontMatter(lines, findings);

  // Headings and list items of the body, each item with the section and subsection it stands in.
  const sections: Heading[] = [];
  const subsections = new Map<string, Heading[]>();
  const items: Item[] = [];
  let section: string | undefined;
  let subsection: string | undefined;
  let item: Item | undefined;
  let afterBlank = false;
  const prose: Record<'visionNow' | 'visionDirection' | 'changeLog', string[]> = { visionNow: [], visionDirection: [], changeLog: [] };
  for (const { number, text, fenced } of contentLines(lines, bodyStart)) {
    // The prose parts keep every line of their section, fenced code and level-three and deeper headings included.
    const heading = fenced ? null : HEADING.exec(text);
    const boundary = heading !== null && (heading[1]!.length === 2 || (heading[1]!.length === 3 && section === 'Vision'));
    if (!boundary) {
      if (section === 'Vision' && subsection === 'Now') prose.visionNow.push(text);
      else if (section === 'Vision' && subsection === 'Direction') prose.visionDirection.push(text);
      else if (section === 'Change log') prose.changeLog.push(text);
    }
    if (fenced) continue;
    if (heading) {
      const level = heading[1]!.length;
      item = undefined;
      if (level === 2) {
        section = heading[2]!;
        subsection = undefined;
        sections.push({ name: section, line: number });
      } else if (level === 3) {
        subsection = heading[2]!;
        if (section !== undefined) subsections.set(section, [...(subsections.get(section) ?? []), { name: subsection, line: number }]);
      }
      afterBlank = false;
      continue;
    }
    if (text.trim() === '') {
      afterBlank = true;
      continue;
    }
    const listItem = LIST_ITEM.exec(text);
    if (listItem) {
      const first = (listItem[1] ?? '').trim();
      item = { line: number, section, subsection, text: first, parts: [first] };
      items.push(item);
    } else if (item !== undefined && (/^[ \t]/u.test(text) || !afterBlank)) {
      item.text = `${item.text} ${text.trim()}`.trim();
      item.parts.push(text.trim());
    } else {
      item = undefined;
    }
    afterBlank = false;
  }

  // Sections: each present once, in order; the optional ones may be absent.
  const requiredSections = SECTIONS.map((rule) => rule.heading);
  const firstOfSection: Heading[] = [];
  for (const rule of SECTIONS) {
    const matches = sections.filter((candidate) => candidate.name === rule.heading);
    if (matches.length === 0) {
      if (rule.optional !== true) findings.push(`Section "## ${rule.heading}" is missing.`);
    } else {
      firstOfSection.push(matches[0]!);
      for (const extra of matches.slice(1)) findings.push(`Section "## ${rule.heading}" appears again at line ${extra.line}; it must appear once, at line ${matches[0]!.line}.`);
    }
  }
  checkOrder([...firstOfSection].sort((left, right) => left.line - right.line), requiredSections, (name) => `"## ${name}"`, findings);

  // Subsections of Vision and Roadmap, each under its own section.
  for (const rule of SECTIONS) {
    if (rule.subsections.length === 0 || !sections.some((candidate) => candidate.name === rule.heading)) continue;
    const present = (subsections.get(rule.heading) ?? []).filter((candidate) => rule.subsections.some((entry) => entry.heading === candidate.name));
    const firsts: Heading[] = [];
    for (const entry of rule.subsections) {
      const matches = present.filter((candidate) => candidate.name === entry.heading);
      if (matches.length === 0) findings.push(`Subsection "### ${entry.heading}" of "## ${rule.heading}" is missing.`);
      else {
        firsts.push(matches[0]!);
        for (const extra of matches.slice(1)) findings.push(`Subsection "### ${entry.heading}" of "## ${rule.heading}" appears again at line ${extra.line}; it must appear once, at line ${matches[0]!.line}.`);
      }
    }
    checkOrder([...firsts].sort((left, right) => left.line - right.line), rule.subsections.map((entry) => entry.heading), (name) => `"### ${name}" of "## ${rule.heading}"`, findings);
  }

  // Clauses.
  const clauses: { scope: GuidelinesClause[]; bounds: GuidelinesClause[]; constraints: GuidelinesClause[]; roadmap: GuidelinesClause[]; escalation: GuidelinesEscalationClause[] } = { scope: [], bounds: [], constraints: [], roadmap: [], escalation: [] };
  const roadmap: Record<GuidelinesRoadmapSection, GuidelinesClause[]> = { now: [], next: [], later: [], notPlanned: [] };
  const seen = new Map<string, { line: number; where: string }>();
  for (const entry of items) {
    const rule = SECTIONS.find((candidate) => candidate.heading === entry.section);
    const expectedKind = rule?.kind;
    const where = entry.section === undefined ? 'before the first section' : `"## ${entry.section}"${entry.subsection !== undefined && rule?.subsections.length ? ` / "### ${entry.subsection}"` : ''}`;
    // An escalation clause keeps its `Paths:` continuation line out of its text and reads its globs from it.
    const paths: string[] = [];
    let entryText = entry.text;
    if (entry.parts[0]!.startsWith('ESCALATION-')) {
      const kept: string[] = [entry.parts[0]!];
      for (const part of entry.parts.slice(1)) {
        const pathsLine = PATHS_LINE.exec(part);
        if (pathsLine) paths.push(...(pathsLine[1] ?? '').split(',').map((glob) => glob.trim()).filter((glob) => glob !== ''));
        else kept.push(part);
      }
      entryText = kept.join(' ').trim();
    }
    const match = CLAUSE.exec(entryText);
    // A clause-bearing context: the section of a kind, and for the roadmap one of its four subsections.
    const roadmapSection = expectedKind === 'roadmap' ? ROADMAP_SUBSECTIONS.find((candidate) => candidate.heading === entry.subsection) : undefined;
    const inClauseContext = expectedKind !== undefined && (expectedKind !== 'roadmap' || roadmapSection !== undefined);
    if (!match) {
      if (inClauseContext) findings.push(`List item at line ${entry.line} under ${where} is not a clause: "${entryText}"; a clause is a list item "- ${KIND_PREFIX[expectedKind]}-<n>: <text>".`);
      else if (expectedKind === 'roadmap') findings.push(`List item at line ${entry.line} under ${where} is not in a roadmap subsection ("### Now", "### Next", "### Later" or "### Not planned"): "${entryText}".`);
      continue;
    }
    const id = `${match[1]}-${match[2]}`;
    const kind = kindOfPrefix(match[1]!);
    const text = (match[3] ?? '').trim();
    if (kind !== expectedKind || !inClauseContext) {
      findings.push(`Clause ${id} at line ${entry.line} stands under ${where}; ${match[1]}-<n> clauses belong under "## ${KIND_SECTION[kind]}"${kind === 'roadmap' ? ' in one of its four subsections' : ''}.`);
    }
    const previous = seen.get(id);
    if (previous) findings.push(`Identifier ${id} is used for two clauses: at line ${previous.line} under ${previous.where} and at line ${entry.line} under ${where}.`);
    else seen.set(id, { line: entry.line, where });
    if (kind !== expectedKind || !inClauseContext) continue;
    if (text === '') findings.push(`Clause ${id} at line ${entry.line} has no text after its identifier.`);
    if (kind === 'escalation') {
      clauses.escalation.push({ id, text, line: entry.line, paths });
      continue;
    }
    const clause: GuidelinesClause = { id, text, line: entry.line };
    clauses[kind].push(clause);
    if (roadmapSection?.key) roadmap[roadmapSection.key].push(clause);
  }

  const proseText = (linesOfPart: readonly string[]): string => linesOfPart.join('\n').trim();
  const vision = { now: proseText(prose.visionNow), direction: proseText(prose.visionDirection) };
  return { frontMatter, clauses, roadmap, vision, changeLog: proseText(prose.changeLog), findings };
}
