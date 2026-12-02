# Vendored schema-validate

This directory is a copy of the library and CLI source (no tests) of the `schema-validate` package from the
json-schema-authoring repository, commit `82b7b2f39074302f7bd7e6ba6c807ea493bef14d`, package version 1.0.0.

`yarn build` compiles it with the rest of the package into `dist/vendor/schema-validate/`, and `bin/schema-validate.js`
runs its CLI. Its dependencies, `ajv` and `yaml`, are declared in the `dependencies` of the sdlc `package.json`.

Local change against the source commit, in `cli/main.ts` only: the version is read from the sdlc `package.json`, four
directory levels above the file, instead of the package's own. Nothing else differs. In particular the CLI still recognizes
TypeScript source by a `src/cli` directory name, which this location does not have, so it runs only as compiled
code; `bin/schema-validate.js` runs it that way and nothing in sdlc runs it under `tsx`.

To refresh the copy, see the README section "Runtime dependencies".
