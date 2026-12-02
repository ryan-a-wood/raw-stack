// @ts-check
// Checks the linters can't do themselves: no suppression comments, no double
// type-casts in production code, and no project config that loosens the shared rules.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectModuleImports,
  isProductionSourceFile,
  isTestOrHelperFile,
  memberPropertyName,
  objectPropertyEntries,
  parseSource,
  spanLine,
  unwrapChain,
  unwrapParens,
  walkAst,
} from "./ast.js";
import { browserTestProblems, playwrightConfigProblems } from "./browser-tests.js";
import { SOURCE_FILE } from "./project.js";
import { projectRetryProblems, retryOptionProblems } from "./retries.js";
import { FILE_SNAPSHOT, INLINE_SNAPSHOT, SNAPSHOT_DIR } from "./snapshots.js";
import { testSkipProblems } from "./test-skips.js";
import { verifyWorkflowProblems } from "./workflows.js";

const SUPPRESSIONS = [
  /oxlint-disable/,
  /oxfmt-ignore/,
  /eslint-disable/,
  /@ts-ignore/,
  /@ts-nocheck/,
  /@ts-expect-error/,
  /dependency-cruiser-ignore/,
];

const SKIP = /(^|\/)(node_modules|dist|coverage)\//;

/**
 * fast-check settings that weaken a property: fewer runs, a fixed seed or path
 * (replays one case instead of searching), time limits that skip runs, more
 * skipped inputs. raw-stack sets the run count for every property.
 */
const ALWAYS_FAST_CHECK_KEYS = new Set([
  "numRuns",
  "interruptAfterTimeLimit",
  "skipAllAfterTimeLimit",
  "maxSkipsPerRun",
]);
const CONTEXTUAL_FAST_CHECK_KEYS = new Set(["seed", "path"]);

const BASE_DEPCRUISE_URL = new URL("../config/dependency-cruiser.cjs", import.meta.url);
const BASE_DEPCRUISE_PATH = fileURLToPath(BASE_DEPCRUISE_URL);
const baseRequire = createRequire(import.meta.url);
const BASE_DEPCRUISE_SNAPSHOT = JSON.stringify(baseRequire(BASE_DEPCRUISE_PATH));
delete baseRequire.cache[BASE_DEPCRUISE_PATH];

const ALLOWED_DEPCRUISE_EXCLUSIONS = new Set([
  "node_modules",
  "^node_modules/",
  "dist",
  "^dist",
  "^dist/",
  "coverage",
  "^coverage",
  "^coverage/",
]);
const SYNTHETIC_SOURCE_PATHS = [
  "src/main.ts",
  "src/browser.tsx",
  "src/modules/app/index.ts",
  "src/modules/app/client.ts",
  "src/modules/app/internal.ts",
  "e2e/app.test.ts",
  "e2e/app.spec.ts",
];

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof RegExp);

/**
 * Check whether an AST node is a TypeScript cast (`TsAsExpression` or `TsTypeAssertion`).
 * @param {any} node
 * @returns {boolean}
 */
function isCastNode(node) {
  return Boolean(node && (node.type === "TsAsExpression" || node.type === "TsTypeAssertion"));
}

/**
 * Detect fast-check property-weakening settings via @swc/core AST (ignoring comments/strings).
 * @param {string} file
 * @param {{ ast: any, lineOf: (spanStart: number) => number }} parsed
 * @returns {string[]}
 */
function fastCheckProblems(file, parsed) {
  const { sources } = collectModuleImports(parsed.ast);
  const importsFastCheck = sources.has("fast-check");
  const inTestScope = isTestOrHelperFile(file, parsed.ast);
  if (!importsFastCheck && !inTestScope) return [];

  /** @type {string[]} */
  const problems = [];
  walkAst(parsed.ast, (node) => {
    if (node.type === "ObjectExpression") {
      for (const { key, node: propNode } of objectPropertyEntries(node)) {
        if (ALWAYS_FAST_CHECK_KEYS.has(key) || (importsFastCheck && CONTEXTUAL_FAST_CHECK_KEYS.has(key))) {
          problems.push(
            `${file}:${spanLine(propNode, parsed.lineOf)}: fast-check settings (${key}). raw-stack sets the run count, and a seed or path only replays one case while you debug. Remove them.`,
          );
        }
      }
    } else if (node.type === "CallExpression") {
      const callee = unwrapChain(node.callee);
      const isConfigureGlobal =
        (callee?.type === "Identifier" && callee.value === "configureGlobal") ||
        memberPropertyName(callee) === "configureGlobal";
      if (isConfigureGlobal) {
        problems.push(
          `${file}:${spanLine(node, parsed.lineOf)}: fast-check settings (configureGlobal). raw-stack sets the run count, and a seed or path only replays one case while you debug. Remove them.`,
        );
      }
    }
  });
  return problems;
}

/**
 * Reject double / chained type-casts (`x as unknown as T`, `<T><unknown>x`, etc.) in production files.
 * @param {string} file
 * @param {{ ast: any, lineOf: (spanStart: number) => number }} parsed
 * @returns {string[]}
 */
function doubleCastProblems(file, parsed) {
  if (!isProductionSourceFile(file)) return [];
  /** @type {string[]} */
  const problems = [];
  /** @type {Set<any>} */
  const seenCasts = new Set();

  walkAst(parsed.ast, (node) => {
    if (!isCastNode(node) || seenCasts.has(node)) return;
    const inner = unwrapParens(node.expression);
    if (!isCastNode(inner)) return;

    let cur = inner;
    while (isCastNode(cur)) {
      seenCasts.add(cur);
      cur = unwrapParens(cur.expression);
    }

    problems.push(
      `${file}:${spanLine(node, parsed.lineOf)}: double type-cast bypasses the type checker. Fix the types instead of casting through unknown/any.`,
    );
  });

  return problems;
}

/**
 * Snapshots go inline, in e2e tests only: there they record what the user sees,
 * and the PR diff shows every change. In unit tests they would only copy the code.
 * @param {string} file @param {string} line @returns {string[]}
 */
function snapshotProblems(file, line) {
  const separate = FILE_SNAPSHOT.exec(line);
  if (separate) return [`${separate[1]} keeps the snapshot in a separate file. Use toMatchInlineSnapshot.`];
  if (!file.startsWith(SNAPSHOT_DIR) && new RegExp(INLINE_SNAPSHOT.source).test(line)) {
    return [`inline snapshot outside ${SNAPSHOT_DIR}. Snapshots record what the user sees, so they go in e2e tests. Assert the expected value here.`];
  }
  return [];
}

/** @param {string} root @param {string} file @returns {string[]} */
function suppressionProblems(root, file) {
  if (!SOURCE_FILE.test(file) || SKIP.test(file)) return [];
  const path = join(root, file);
  if (!existsSync(path)) return [];
  const problems = [];
  const source = readFileSync(path, "utf8");
  for (const [i, line] of source.split("\n").entries()) {
    const hit = SUPPRESSIONS.find((re) => re.test(line));
    if (hit) problems.push(`${file}:${i + 1}: suppression comment (${hit.source}). Fix the cause instead.`);
    problems.push(...snapshotProblems(file, line).map((p) => `${file}:${i + 1}: ${p}`));
  }
  const parsed = parseSource(file, source);
  if (parsed) {
    problems.push(...fastCheckProblems(file, parsed), ...doubleCastProblems(file, parsed));
  }
  problems.push(...retryOptionProblems(file, source), ...testSkipProblems(file, source), ...browserTestProblems(file, source));
  return problems;
}

/** @param {string} text */
function parseJsonc(text) {
  const noComments = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? "");
  return JSON.parse(noComments.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * Check whether a tsconfig `include` or `exclude` glob pattern matches `targetPath`.
 * Follows TypeScript's directory convention (`"src"` matches `"src"` and `"src/..."`).
 * @param {string} pattern
 * @param {string} targetPath
 * @returns {boolean}
 */
function tsconfigGlobMatches(pattern, targetPath) {
  const normalized = pattern.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized) return false;
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__GLOBSTAR_SLASH__")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__GLOBSTAR_SLASH__/g, "(?:.*/)?")
    .replace(/__GLOBSTAR__/g, ".*");
  return new RegExp(`^${escaped}(?:/.*)?$`).test(targetPath);
}

/**
 * Walk relative `.ts`/`.tsx`/`.mts`/`.cts` files under `dir` (up to a bounded depth).
 * @param {string} root
 * @param {string} dir
 * @returns {string[]}
 */
function listProjectTsFiles(root, dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "coverage") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listProjectTsFiles(root, full));
    } else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) {
      out.push(relative(root, full).split("\\").join("/"));
    }
  }
  return out;
}

/** @param {string} root @returns {string[]} */
function tsconfigProblems(root) {
  const path = join(root, "tsconfig.json");
  if (!existsSync(path)) return ["tsconfig.json is missing."];
  let config;
  try {
    config = parseJsonc(readFileSync(path, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return [`tsconfig.json is invalid JSON: ${reason}`];
  }
  if (!isObject(config)) return ["tsconfig.json must be a JSON object."];

  const base = parseJsonc(readFileSync(new URL("../config/tsconfig.json", import.meta.url), "utf8"));
  const problems = [];
  if (config["extends"] !== "raw-stack/tsconfig.json") {
    problems.push('tsconfig.json must have "extends": "raw-stack/tsconfig.json".');
  }
  const compilerOptions = config["compilerOptions"];
  if (compilerOptions !== undefined && !isObject(compilerOptions)) {
    problems.push('tsconfig.json "compilerOptions" must be an object.');
  } else if (isObject(compilerOptions)) {
    for (const [key, value] of Object.entries(compilerOptions)) {
      if (key in base.compilerOptions && JSON.stringify(base.compilerOptions[key]) !== JSON.stringify(value)) {
        problems.push(`tsconfig.json overrides the shared "${key}". Remove it.`);
      }
    }
  }

  const srcFiles = listProjectTsFiles(root, join(root, "src"));
  const includeTargets = srcFiles.length > 0 ? srcFiles : ["src/main.ts", "src/modules/app/index.ts"];
  if ("include" in config && config["include"] !== undefined) {
    const include = config["include"];
    if (!Array.isArray(include) || !include.every((p) => typeof p === "string")) {
      problems.push('tsconfig.json "include" must be an array of strings covering "src".');
    } else if (
      include.length === 0 ||
      !includeTargets.every((target) => include.some((pat) => tsconfigGlobMatches(pat, target)))
    ) {
      problems.push('tsconfig.json "include" must cover "src" (e.g. ["src", "e2e"]).');
    }
  }

  if ("files" in config && config["files"] !== undefined) {
    const files = config["files"];
    if (!Array.isArray(files) || !files.every((f) => typeof f === "string")) {
      problems.push('tsconfig.json "files" must be an array of strings.');
    } else if (!("include" in config) || config["include"] === undefined) {
      const normalizedFiles = new Set(files.map((f) => f.trim().replace(/^\.\//, "")));
      if (!includeTargets.every((target) => normalizedFiles.has(target))) {
        problems.push('tsconfig.json "files" (without "include") must cover all src/ files, or remove "files".');
      }
    }
  }

  if ("exclude" in config && config["exclude"] !== undefined) {
    const exclude = config["exclude"];
    if (!Array.isArray(exclude) || !exclude.every((p) => typeof p === "string")) {
      problems.push('tsconfig.json "exclude" must be an array of strings.');
    } else {
      const excludeTargets = [...new Set(["src", "src/main.ts", "src/modules/app/index.ts", "src/modules/app/view.tsx", ...srcFiles])];
      for (const pat of exclude) {
        if (excludeTargets.some((target) => tsconfigGlobMatches(pat, target))) {
          problems.push(`tsconfig.json "exclude" hides src/ ("${pat}"). Remove it.`);
        }
      }
    }
  }

  return problems;
}

/** @param {string} root @returns {string[]} */
function viteConfigProblems(root) {
  const path = join(root, "vite.config.ts");
  if (!existsSync(path)) return ["vite.config.ts is missing."];
  const text = readFileSync(path, "utf8");
  const parsed = parseSource("vite.config.ts", text);
  if (!parsed) return ["vite.config.ts couldn't be parsed."];

  const { namedLocals } = collectModuleImports(parsed.ast);
  /** @type {Set<string>} */
  const rawStackNames = new Set();
  for (const [local, info] of namedLocals.entries()) {
    if (info.source === "raw-stack/vite" && info.imported === "rawStack") {
      rawStackNames.add(local);
    }
  }

  /** @type {Map<string, any>} */
  const bindings = new Map();
  for (const item of parsed.ast.body ?? []) {
    if (item?.type === "VariableDeclaration") {
      for (const decl of item.declarations ?? []) {
        if (decl?.id?.type === "Identifier" && decl.init) {
          bindings.set(decl.id.value, decl.init);
        }
      }
    }
  }

  /** @param {any} node @returns {boolean} */
  const isRawStackCall = (node) => {
    /** @type {Set<string>} */
    const seen = new Set();
    let cur = unwrapParens(node);
    while (cur?.type === "Identifier" && bindings.has(cur.value) && !seen.has(cur.value)) {
      seen.add(cur.value);
      cur = unwrapParens(bindings.get(cur.value));
    }
    return cur?.type === "CallExpression" && cur.callee?.type === "Identifier" && rawStackNames.has(cur.callee.value);
  };

  let hasSpread = false;
  walkAst(parsed.ast, (node) => {
    if (node.type === "SpreadElement" && isRawStackCall(node.arguments ?? node.argument)) {
      hasSpread = true;
    }
  });

  if (!hasSpread) return ["vite.config.ts must spread ...rawStack() into defineConfig."];
  return [];
}

const SHARED_RULES = [
  "deep-modules",
  "deep-modules-from-outside",
  "submodule-encapsulation",
  "submodule-encapsulation-from-parent",
  "module-max-depth",
  "module-max-depth-from",
  "module-max-depth-orphan",
  "client-no-node",
  "client-no-server",
  "e2e-no-src",
  "no-circular",
  "no-orphans",
  "not-to-unresolvable",
  "no-undeclared-deps",
  "not-to-dev-dep",
  "not-to-test",
  "not-to-testing",
];
const SHARED_RULE_SET = new Set(SHARED_RULES);

/**
 * Check whether a single `extends` entry points at `raw-stack/dependency-cruiser`.
 * @param {string} entry
 * @param {string} realBase
 * @returns {boolean}
 */
function isSharedDepcruiseEntry(entry, realBase) {
  if (
    entry === "raw-stack/dependency-cruiser" ||
    entry.endsWith("/config/dependency-cruiser.cjs") ||
    entry.endsWith("\\config\\dependency-cruiser.cjs")
  ) {
    return true;
  }
  try {
    return realpathSync(entry) === realBase;
  } catch {
    return false;
  }
}

/**
 * Check whether `config.extends` references only `raw-stack/dependency-cruiser`.
 * @param {unknown} ext
 * @returns {boolean}
 */
function extendsSharedDepcruise(ext) {
  let realBase;
  try {
    realBase = realpathSync(BASE_DEPCRUISE_PATH);
  } catch {
    realBase = BASE_DEPCRUISE_PATH;
  }
  if (typeof ext === "string") return isSharedDepcruiseEntry(ext, realBase);
  if (Array.isArray(ext) && ext.length > 0) {
    return ext.every((entry) => typeof entry === "string" && isSharedDepcruiseEntry(entry, realBase));
  }
  return false;
}

/**
 * Extract regex path pattern strings from dependency-cruiser `exclude` or `doNotFollow` option.
 * @param {unknown} value
 * @returns {{ patterns: string[], invalid: boolean }}
 */
function extractDepcruisePatterns(value) {
  if (typeof value === "string") return { patterns: [value], invalid: false };
  if (value instanceof RegExp) return { patterns: [value.source], invalid: false };
  if (Array.isArray(value)) {
    /** @type {string[]} */
    const patterns = [];
    for (const v of value) {
      if (typeof v === "string") patterns.push(v);
      else if (v instanceof RegExp) patterns.push(v.source);
      else return { patterns: [], invalid: true };
    }
    return { patterns, invalid: false };
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (keys.some((k) => k !== "path")) return { patterns: [], invalid: true };
    if (!("path" in value) || value["path"] === undefined) return { patterns: [], invalid: false };
    return extractDepcruisePatterns(value["path"]);
  }
  return { patterns: [], invalid: true };
}

/** @param {string} root @returns {string[]} */
function depcruiseProblems(root) {
  const path = join(root, ".dependency-cruiser.cjs");
  if (!existsSync(path)) return [".dependency-cruiser.cjs is missing."];

  const req = createRequire(path);
  let resolved;
  try {
    resolved = req.resolve(path);
  } catch (err) {
    const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return [`.dependency-cruiser.cjs couldn't be loaded: ${reason}`];
  }

  /** @type {string[]} */
  const cacheKeysToClear = [resolved, BASE_DEPCRUISE_PATH];
  try {
    cacheKeysToClear.push(req.resolve("raw-stack/dependency-cruiser"));
  } catch {
    // raw-stack may not be linked in minimal fixtures
  }
  for (const key of cacheKeysToClear) delete req.cache[key];

  let config;
  let mutatedBase = false;
  try {
    config = req(resolved);
    for (const key of cacheKeysToClear) {
      if (key === resolved) continue;
      const cached = req.cache[key];
      if (cached && JSON.stringify(cached.exports) !== BASE_DEPCRUISE_SNAPSHOT) {
        mutatedBase = true;
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return [`.dependency-cruiser.cjs couldn't be loaded: ${reason}`];
  } finally {
    for (const key of cacheKeysToClear) delete req.cache[key];
  }

  if (!isObject(config)) {
    return [".dependency-cruiser.cjs must export a configuration object."];
  }

  /** @type {string[]} */
  const problems = [];
  if (mutatedBase) {
    problems.push(".dependency-cruiser.cjs mutates the shared raw-stack dependency-cruiser config. Don't mutate the extended config.");
  }
  if (!extendsSharedDepcruise(config["extends"])) {
    problems.push('.dependency-cruiser.cjs must extend "raw-stack/dependency-cruiser".');
  }

  if (config["forbidden"] !== undefined) {
    if (!Array.isArray(config["forbidden"])) {
      problems.push('.dependency-cruiser.cjs "forbidden" must be an array.');
    } else {
      for (const rule of config["forbidden"]) {
        if (isObject(rule) && typeof rule["name"] === "string" && SHARED_RULE_SET.has(rule["name"])) {
          problems.push(`.dependency-cruiser.cjs redefines the shared rule "${rule["name"]}". Remove it.`);
        }
      }
    }
  }

  const options = config["options"];
  if (options !== undefined) {
    if (!isObject(options)) {
      problems.push('.dependency-cruiser.cjs "options" must be an object.');
    } else {
      if (options["parser"] !== undefined && options["parser"] !== "swc") {
        problems.push('.dependency-cruiser.cjs options.parser must remain "swc".');
      }
      for (const narrowingKey of ["includeOnly", "focus", "reaches"]) {
        if (narrowingKey in options && options[narrowingKey] !== undefined) {
          problems.push(`.dependency-cruiser.cjs options.${narrowingKey} narrows which modules dependency-cruiser checks. Remove it.`);
        }
      }
      const realFiles = [...listProjectTsFiles(root, join(root, "src")), ...listProjectTsFiles(root, join(root, "e2e"))];
      const checkTargets = [...new Set([...SYNTHETIC_SOURCE_PATHS, ...realFiles])];
      for (const key of ["exclude", "doNotFollow"]) {
        const rawOpt = options[key];
        if (rawOpt === undefined) continue;
        const { patterns, invalid } = extractDepcruisePatterns(rawOpt);
        if (invalid) {
          problems.push(`.dependency-cruiser.cjs options.${key} has an invalid pattern.`);
          continue;
        }
        for (const pat of patterns) {
          if (ALLOWED_DEPCRUISE_EXCLUSIONS.has(pat)) continue;
          let re;
          try {
            re = new RegExp(pat);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            problems.push(`.dependency-cruiser.cjs options.${key} has invalid regex "${pat}": ${reason}`);
            continue;
          }
          if (checkTargets.some((target) => re.test(target)) || /(?:^|[^a-zA-Z0-9_])src(?:\/|$|\\b|\W)/.test(pat)) {
            problems.push(
              `.dependency-cruiser.cjs options.${key} hides src/ or e2e/ modules ("${pat}"). Only dist, coverage, and node_modules may be excluded.`,
            );
          }
        }
      }
    }
  }

  return problems;
}

/**
 * @param {string} root
 * @param {string[]} files files to scan for suppression comments
 * @returns {string[]} one line per problem
 */
export function guard(root, files) {
  return [
    ...files.flatMap((file) => suppressionProblems(root, file)),
    ...tsconfigProblems(root),
    ...viteConfigProblems(root),
    ...depcruiseProblems(root),
    ...projectRetryProblems(root),
    ...playwrightConfigProblems(root),
    ...verifyWorkflowProblems(root),
  ];
}
