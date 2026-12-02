/**
 * The registry of the CLI command fixtures (WI-0277).
 *
 * Every command contributes the rows, captured output literals and parser snapshot entry that
 * tests/support/cli-command-fixture.ts assembles into MODULE_ROWS, CAPTURED_ROWS and PARSER_SNAPSHOT as one
 * JSON file of its own in this directory, named after the command (`work-item-new-edit.json`). The registry finds
 * the files by reading the directory, so no file lists them: adding a command adds a file and edits no shared
 * file. The rows of the root and of the groups that are no command module share `root-and-groups.json`.
 *
 * A contribution file is one JSON object with the optional sections
 * - `rows`: `{ "<module command>": [row spec, ...] }`, the hand-written rows of that module;
 * - `parser`: `{ "<command>": parser configuration }`, the parser snapshot entry of that command;
 * - `captured`: `{ "<row id>": captured row }`, the output literals captured for those rows.
 * The files are plain data because the tables are read synchronously when the fixture module loads.
 *
 * This module holds only the loader and does not import tests/support/cli-command-fixture.ts at run time (its
 * type imports are erased), so that module can load it. Only `.json` files of the directory are read.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapturedRow, ModuleRowSpec, ParserConfiguration } from '../cli-command-fixture.js';

/** The directory of the repository's own contribution files. */
export const CONTRIBUTION_DIRECTORY = dirname(fileURLToPath(import.meta.url));

/** The sections of one contribution file. */
export interface Contribution {
  readonly rows?: Readonly<Record<string, readonly ModuleRowSpec[]>>;
  readonly parser?: Readonly<Record<string, ParserConfiguration>>;
  readonly captured?: Readonly<Record<string, CapturedRow>>;
}

/** For each key of an assembled table, the name of the contribution file it came from. */
export interface RegistrySources {
  readonly rows: Readonly<Record<string, string>>;
  readonly parser: Readonly<Record<string, string>>;
  readonly captured: Readonly<Record<string, string>>;
}

export interface FixtureRegistry {
  /** The hand-written rows of every module, keyed by module command. */
  readonly moduleRows: Readonly<Record<string, readonly ModuleRowSpec[]>>;
  /** The parser configuration of every command module, keyed by command. */
  readonly parserSnapshot: Readonly<Record<string, ParserConfiguration>>;
  /** The captured output of every row, keyed by row id. */
  readonly capturedRows: Readonly<Record<string, CapturedRow>>;
  /** The contribution file of every module, command and row id; no entry names tests/support/cli-command-fixture.ts. */
  readonly sources: RegistrySources;
}

/**
 * Assembles the tables from the `.json` files of `directory`, read in file-name order. A key that two files both
 * give is an error that names both files, so a contribution never silently replaces another.
 */
export function loadFixtureRegistry(directory: string = CONTRIBUTION_DIRECTORY): FixtureRegistry {
  const moduleRows: Record<string, readonly ModuleRowSpec[]> = {};
  const parserSnapshot: Record<string, ParserConfiguration> = {};
  const capturedRows: Record<string, CapturedRow> = {};
  const sources: { rows: Record<string, string>; parser: Record<string, string>; captured: Record<string, string> } = { rows: {}, parser: {}, captured: {} };
  const merge = <T>(section: string, file: string, into: Record<string, T>, from: Readonly<Record<string, T>> | undefined, sourceOf: Record<string, string>): void => {
    for (const [key, value] of Object.entries(from ?? {})) {
      if (key in into) throw new Error(`${section} entry "${key}" is contributed by both ${sourceOf[key]} and ${file}`);
      into[key] = value;
      sourceOf[key] = file;
    }
  };
  for (const file of readdirSync(directory).filter((name) => name.endsWith('.json')).sort()) {
    const contribution = JSON.parse(readFileSync(join(directory, file), 'utf8')) as Contribution;
    merge('rows', file, moduleRows, contribution.rows, sources.rows);
    merge('parser', file, parserSnapshot, contribution.parser, sources.parser);
    merge('captured', file, capturedRows, contribution.captured, sources.captured);
  }
  return { moduleRows, parserSnapshot, capturedRows, sources };
}
