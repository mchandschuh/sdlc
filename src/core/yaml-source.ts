import YAML from 'yaml';

// Validating a work item reads the same few task records many times: once per check and once per resolved reference. The
// files are read every time, but a text that was parsed before is not parsed again: the result depends on the text alone.

const LIMIT = 64;

/** `parse` remembering its results by text. Every caller gets a copy of its own. A text that does not parse throws each time. */
function rememberByText(parse: (source: string) => unknown): (source: string) => unknown {
  const values = new Map<string, unknown>();
  return (source) => {
    const known = values.has(source);
    const value = known ? values.get(source) : parse(source);
    // The text used last is the last entry, so the first entry is the one to drop.
    if (known) values.delete(source);
    else if (values.size >= LIMIT) values.delete(values.keys().next().value!);
    values.set(source, value);
    return structuredClone(value);
  };
}

/** `YAML.parse(source)`. */
export const parseYaml = rememberByText((source) => YAML.parse(source));

/** The value of `source` when it is one YAML 1.2 document with unique keys and no error; otherwise throws an error with no path. */
export const parseSingleYamlDocument = rememberByText((source) => {
  const documents = YAML.parseAllDocuments(source, { version: '1.2', uniqueKeys: true });
  if (documents.length !== 1 || documents[0]!.errors.length > 0) throw new InvalidYamlDocumentError();
  return documents[0]!.toJSON();
});

export class InvalidYamlDocumentError extends Error {
  constructor() {
    super('Not a single valid YAML document.');
  }
}
