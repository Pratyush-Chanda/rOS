/**
 * Vendored YAML parser for the Compose-to-manifest translator (Stage 9).
 *
 * Re-exports js-yaml 4.1.1 (nodeca/js-yaml, MIT licence) from
 * ./js-yaml-4.1.1.cjs, a byte-identical copy of the registry bundle:
 *   https://registry.npmjs.org/js-yaml/-/js-yaml-4.1.1.tgz
 *   sha512-qQKT4zQxXl8lLwBtHMWwaTcGfFOZviOJet3Oy/xmGk2gZH677CJM9EvtfdSkgWcATZhj/55JZ0rmy3myCT5lsA==
 * Published 2025-11-12 (at least 14 days before 2026-12-20). The bundle has no
 * runtime dependencies: argparse is only the js-yaml command-line tool and is not
 * part of this bundle. The licence text is kept at ./LICENSE.js-yaml-4.1.1.
 *
 * Only js-yaml's safe entry point is re-exported (as `load`; in js-yaml 4, `load`
 * is the safe schema by default), so executable YAML tags such as !!js/function are
 * rejected by the parser. The full-constructor schemas are never exposed.
 *
 * host/ is ESM while the vendored bundle is CommonJS/UMD, so the bundle is loaded
 * through createRequire(import.meta.url) rather than a bare import of "js-yaml".
 */

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// host/ is ESM ("type": "module" in host/package.json), so requiring the vendored
// bundle as ./js-yaml-4.1.1.cjs forces CommonJS evaluation and returns the UMD
// exports object instead of an ES module namespace.
const jsYaml = require("./js-yaml-4.1.1.cjs");

// js-yaml 4 removed the safeLoad/safeDump aliases: yaml.load is safe by default,
// and the executable-tag schemas are only reachable via explicitly constructed
// Schema objects, which this wrapper never exposes.
export const load = jsYaml.load;
export const YAMLException = jsYaml.YAMLException;
