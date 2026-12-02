// @ts-check
// Checks the resolved settings vite.config.ts produces (test, lint, fmt, staged),
// and rejects non-.ts root vite.config.* files that Vite would load instead.
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { rawStack } from "../config/vite.js";
import { NO_RETRIES } from "./retries.js";
import { SOURCE_FILE } from "./project.js";

/** Root test settings that would change which tests run or how strictly. */
const FORBIDDEN = ["include", "exclude", "dir", "root", "allowOnly", "testNamePattern", "project"];
const NON_TS_VITE_CONFIG = /^vite\.config\.(?:[cm]?js|[cm]ts)$/;
const SAMPLE_SOURCE_PATHS = ["src/main.ts", "src/browser.tsx", "src/modules/app/index.ts", "e2e/app.test.ts", "e2e/app.spec.ts"];

let importSeq = 0;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Key-order-independent structural equality check for JSON-like config values.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aObj = /** @type {Record<string, unknown>} */ (a);
    const bObj = /** @type {Record<string, unknown>} */ (b);
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.hasOwn(bObj, k) && deepEqual(aObj[k], bObj[k]));
  }
  return false;
}

/**
 * Convert a glob pattern (e.g. from lint.ignorePatterns) to a RegExp and check
 * whether it matches a project-relative path like `src/main.ts`.
 * @param {string} pattern
 * @param {string} targetPath
 * @returns {boolean}
 */
function ignoreGlobMatches(pattern, targetPath) {
  const trimmed = pattern.trim().replace(/^\.\//, "").replace(/^\//, "");
  if (!trimmed || trimmed.startsWith("!")) return false;
  const normalized = trimmed.replace(/\/+$/, "");
  if (!normalized) return false;

  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__GLOBSTAR_SLASH__")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__GLOBSTAR_SLASH__/g, "(?:.*/)?")
    .replace(/__GLOBSTAR__/g, ".*");

  if (!normalized.includes("/")) {
    return new RegExp(`^(?:.*/)?${escaped}(?:/.*)?$`).test(targetPath);
  }
  return new RegExp(`^${escaped}(?:/.*)?$`).test(targetPath);
}

/**
 * List project-relative source files under `dir` (excluding node_modules/dist/coverage).
 * @param {string} root
 * @param {string} dir
 * @returns {string[]}
 */
function listSourcePaths(root, dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "coverage") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourcePaths(root, full));
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
      out.push(relative(root, full).split("\\").join("/"));
    }
  }
  return out;
}

/**
 * Validate `ignorePatterns` arrays in `lint` or `fmt` so they don't hide `src/` or `e2e/`.
 * @param {unknown} patterns
 * @param {string} ownerLabel
 * @param {string[]} realPaths
 * @returns {string[]}
 */
function ignorePatternProblems(patterns, ownerLabel, realPaths) {
  if (patterns === undefined) return [];
  if (!Array.isArray(patterns)) {
    return [`vite.config.ts sets invalid ${ownerLabel} "ignorePatterns". Expected an array of strings.`];
  }
  const checkPaths = [...new Set([...SAMPLE_SOURCE_PATHS, ...realPaths])];
  /** @type {string[]} */
  const problems = [];
  for (const pat of patterns) {
    if (typeof pat !== "string") {
      problems.push(`vite.config.ts sets non-string entry in ${ownerLabel} "ignorePatterns".`);
      continue;
    }
    const normalized = pat.trim().replace(/^\.\//, "").replace(/^\//, "");
    if (!normalized.startsWith("!") && (/^(?:src|e2e)(?:\/|$)/.test(normalized) || checkPaths.some((sample) => ignoreGlobMatches(pat, sample)))) {
      problems.push(`vite.config.ts ${ownerLabel} "ignorePatterns" (${pat}) hides src/ or e2e/ files. Remove it.`);
    }
  }
  return problems;
}

/** @param {string} path @returns {Promise<unknown>} */
async function loadConfig(path) {
  const mod = await import(`${pathToFileURL(path).href}?t=${Date.now()}-${++importSeq}`);
  const exported = mod.default;
  return typeof exported === "function" ? exported({ command: "serve", mode: "test" }) : exported;
}

/** @param {Record<string, unknown>} test @returns {string[]} */
function compareTest(test) {
  const shared = rawStack().test;
  const problems = [];
  if (!deepEqual(test["projects"], shared.projects)) {
    problems.push('vite.config.ts changes test "projects". The unit and e2e projects come only from raw-stack.');
  }
  if (test["passWithNoTests"] !== shared.passWithNoTests) {
    problems.push('vite.config.ts changes test "passWithNoTests". Remove it.');
  }
  for (const key of FORBIDDEN) {
    if (key in test) problems.push(`vite.config.ts sets test "${key}", which changes which tests run or how they pass. Remove it.`);
  }
  if ("retry" in test) problems.push(`vite.config.ts sets test "retry". ${NO_RETRIES}`);
  const tags = Array.isArray(test["tags"]) ? test["tags"].filter(isObject) : [];
  for (const tag of tags.filter((t) => "retry" in t)) {
    problems.push(`vite.config.ts gives test tag "${String(tag["name"])}" a retry. ${NO_RETRIES}`);
  }
  const env = isObject(test["env"]) ? Object.keys(test["env"]) : [];
  for (const key of env.filter((k) => k.startsWith("RAW_STACK_"))) {
    problems.push(`vite.config.ts sets test env "${key}". raw-stack sets it. Remove it.`);
  }
  if (env.includes("UPDATE_SNAPSHOT") || "update" in test) {
    problems.push("vite.config.ts lets tests rewrite their snapshots. Snapshots change only by hand, so the PR shows each change. Remove it.");
  }
  return problems;
}

/** @param {unknown} lint @param {string[]} realPaths @returns {string[]} */
function compareLint(lint, realPaths) {
  if (!isObject(lint)) {
    return ["vite.config.ts has no lint settings. Spread ...rawStack() into defineConfig."];
  }
  const shared = rawStack().lint;
  /** @type {string[]} */
  const problems = [];

  const requiredPlugins = Array.isArray(shared["plugins"]) ? shared["plugins"] : [];
  if (!Array.isArray(lint["plugins"])) {
    problems.push('vite.config.ts removes lint "plugins". Keep all plugins from rawStack().lint.plugins.');
  } else {
    for (const plugin of requiredPlugins) {
      if (!lint["plugins"].includes(plugin)) {
        problems.push(`vite.config.ts removes required lint plugin "${String(plugin)}". Keep all plugins from rawStack().lint.plugins.`);
      }
    }
  }

  const requiredCategories = isObject(shared["categories"]) ? shared["categories"] : {};
  if (!isObject(lint["categories"])) {
    problems.push('vite.config.ts removes lint "categories". Keep categories from rawStack().lint.categories.');
  } else {
    for (const [cat, expected] of Object.entries(requiredCategories)) {
      if (lint["categories"][cat] !== expected) {
        problems.push(`vite.config.ts changes lint category "${cat}" (expected ${JSON.stringify(expected)}). Keep categories from rawStack().`);
      }
    }
  }

  const options = lint["options"];
  if (!isObject(options)) {
    problems.push('vite.config.ts removes lint "options". Keep typeAware: true and typeCheck: true from rawStack().');
  } else {
    if (options["typeAware"] !== true) {
      problems.push('vite.config.ts disables lint "options.typeAware". Keep typeAware: true from rawStack().');
    }
    if (options["typeCheck"] !== true) {
      problems.push('vite.config.ts disables lint "options.typeCheck". Keep typeCheck: true from rawStack().');
    }
  }

  const sharedRules = isObject(shared["rules"]) ? shared["rules"] : {};
  if (!isObject(lint["rules"])) {
    problems.push('vite.config.ts removes lint "rules". Keep all shared rules from rawStack().lint.rules.');
  } else {
    for (const [rule, expected] of Object.entries(sharedRules)) {
      if (expected === "off") continue;
      if (!deepEqual(lint["rules"][rule], expected)) {
        problems.push(`vite.config.ts weakens or removes shared lint rule "${rule}". Keep it at ${JSON.stringify(expected)}.`);
      }
    }
  }

  problems.push(...ignorePatternProblems(lint["ignorePatterns"], "lint", realPaths));

  if (lint["overrides"] !== undefined) {
    if (!Array.isArray(lint["overrides"])) {
      problems.push('vite.config.ts sets invalid lint "overrides".');
    } else {
      const sharedOverrides = Array.isArray(shared["overrides"]) ? shared["overrides"] : [];
      for (const entry of lint["overrides"]) {
        if (sharedOverrides.some((so) => deepEqual(entry, so))) continue;
        if (!isObject(entry)) continue;
        if ("plugins" in entry || "categories" in entry || "options" in entry) {
          problems.push("vite.config.ts weakens lint plugins, categories, or options in lint.overrides. Remove it.");
        }
        if (isObject(entry["rules"])) {
          for (const [rule, val] of Object.entries(entry["rules"])) {
            if (rule in sharedRules && sharedRules[rule] !== "off" && !deepEqual(val, sharedRules[rule])) {
              problems.push(`vite.config.ts weakens shared lint rule "${rule}" in lint.overrides. Remove it.`);
            }
          }
        }
      }
    }
  }

  return problems;
}

/** @param {unknown} fmt @param {string[]} realPaths @returns {string[]} */
function compareFmt(fmt, realPaths) {
  if (!isObject(fmt)) {
    return ['vite.config.ts removes or disables "fmt" settings. Keep fmt from rawStack().'];
  }
  return ignorePatternProblems(fmt["ignorePatterns"], "fmt", realPaths);
}

/** @param {unknown} staged @returns {string[]} */
function compareStaged(staged) {
  if (!isObject(staged)) {
    return ['vite.config.ts removes or disables "staged" settings. Keep staged hooks from rawStack().'];
  }
  const wildcard = staged["*"];
  const commands = Array.isArray(wildcard) ? wildcard : typeof wildcard === "string" ? [wildcard] : null;
  if (!commands || !commands.every((c) => typeof c === "string")) {
    return ['vite.config.ts removes staged "*" hooks. Keep ["vp check --fix", "raw-stack guard"] from rawStack().'];
  }
  const normalized = commands.map((c) => c.trim());
  /** @type {string[]} */
  const problems = [];
  if (!normalized.some((c) => c === "vp check --fix" || c === "vp check")) {
    problems.push('vite.config.ts removes "vp check --fix" from staged "*" hooks. Keep it from rawStack().');
  }
  if (!normalized.some((c) => c === "raw-stack guard" || c === "pnpm exec raw-stack guard")) {
    problems.push('vite.config.ts removes "raw-stack guard" from staged "*" hooks. Keep it from rawStack().');
  }
  return problems;
}

/**
 * Load vite.config.ts and check its resolved test, lint, fmt, and staged settings against rawStack().
 * Also rejects non-.ts root vite.config.* files that Vite would load instead.
 * Fails closed: a config that can't be loaded is a problem too.
 * @param {string} root @returns {Promise<string[]>}
 */
export async function testConfigProblems(root) {
  const problems = readdirSync(root)
    .filter((f) => NON_TS_VITE_CONFIG.test(f) && f !== "vite.config.ts")
    .map((f) => `${f}: name the Vite config vite.config.ts, so the guard checks it.`);

  const path = join(root, "vite.config.ts");
  if (!existsSync(path)) return problems; // guard() reports the missing file

  let config;
  try {
    config = await loadConfig(path);
  } catch (err) {
    const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return [...problems, `vite.config.ts couldn't be loaded to check its settings: ${reason}`];
  }
  if (!isObject(config)) {
    return [...problems, "vite.config.ts must export a config object. Spread ...rawStack() into defineConfig."];
  }
  if (!isObject(config["test"])) {
    problems.push("vite.config.ts has no test settings. Spread ...rawStack() into defineConfig.");
  } else {
    problems.push(...compareTest(config["test"]));
  }
  const realPaths = [...listSourcePaths(root, join(root, "src")), ...listSourcePaths(root, join(root, "e2e"))];
  problems.push(...compareLint(config["lint"], realPaths), ...compareFmt(config["fmt"], realPaths), ...compareStaged(config["staged"]));
  return problems;
}
