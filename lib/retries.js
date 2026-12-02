// @ts-check
// Zero test retries. A retry turns a failing test into a passing one without
// fixing anything, so a flaky test hides a real bug or a broken test. Fix the
// cause, or delete the test if it no longer states a requirement.
//
// Vitest and Playwright can retry from the config (checked in test-config.js and
// browser-tests.js), from options on a test or suite, from a tag, from the
// command line, and from a vitest.config.* file, which Vitest reads instead of
// vite.config.ts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isTestOrHelperFile,
  memberPropertyName,
  objectPropertyEntries,
  parseSource,
  spanLine,
  walkAst,
} from "./ast.js";

export const NO_RETRIES =
  "Tests don't retry: fix what makes the test flaky, or delete the test if it no longer states a requirement.";

/** Files that use a test runner's API, where `retry` or skip calls belong to a test framework. */
export const TEST_API = /\bfrom\s*["'](?:vite-plus\/test|vitest|@playwright\/test)["']/;

/** `--retry 2`, `--retry=2` (Vitest) or `--retries` (Playwright). */
const RETRY_FLAG = /--retr(?:y|ies)\b/;

/** Vitest reads these before vite.config.ts, so they would replace the checked config. */
const VITEST_CONFIG = /^vitest\.(?:config|workspace)\.[cm]?[jt]s$/;

/**
 * A retry option in a test file, e2e/smoke file, test helper/fixture, or file
 * using a test runner's API. Inspected via @swc/core AST (ignoring comments/strings).
 * @param {string} file @param {string} source @returns {string[]}
 */
export function retryOptionProblems(file, source) {
  const parsed = parseSource(file, source);
  if (!parsed || !isTestOrHelperFile(file, parsed.ast)) return [];
  /** @type {string[]} */
  const problems = [];
  walkAst(parsed.ast, (node) => {
    if (node.type === "ObjectExpression") {
      for (const { key, node: propNode } of objectPropertyEntries(node)) {
        if (key === "retry" || key === "retries") {
          problems.push(`${file}:${spanLine(propNode, parsed.lineOf)}: test sets "${key}". ${NO_RETRIES}`);
        }
      }
    } else if (node.type === "AssignmentExpression" && node.operator === "=") {
      const prop = memberPropertyName(node.left);
      if (prop === "retry" || prop === "retries") {
        problems.push(`${file}:${spanLine(node, parsed.lineOf)}: test sets "${prop}". ${NO_RETRIES}`);
      }
    }
  });
  return problems;
}

/** @param {string} path @returns {string[]} */
function workflowFiles(path) {
  if (!existsSync(path)) return [];
  return readdirSync(path)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => join(path, f));
}

/**
 * Retries the project can turn on outside its test files: a vitest.config.*
 * file, or a retry flag in a package.json script or a CI workflow.
 * @param {string} root @returns {string[]}
 */
export function projectRetryProblems(root) {
  const problems = readdirSync(root)
    .filter((f) => VITEST_CONFIG.test(f))
    .map((f) => `${f}: Vitest reads it instead of vite.config.ts, so the guard can't check it. Put test settings in vite.config.ts.`);
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsedPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const scripts = parsedPkg && typeof parsedPkg === "object" && !Array.isArray(parsedPkg) ? parsedPkg.scripts ?? {} : {};
      for (const [name, command] of Object.entries(scripts)) {
        if (typeof command === "string" && RETRY_FLAG.test(command)) {
          problems.push(`package.json script "${name}" passes a retry flag. ${NO_RETRIES}`);
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
      problems.push(`package.json is invalid JSON: ${reason}`);
    }
  }
  for (const path of workflowFiles(join(root, ".github", "workflows"))) {
    if (RETRY_FLAG.test(readFileSync(path, "utf8"))) {
      problems.push(`${path.slice(root.length + 1)} passes a retry flag to the tests. ${NO_RETRIES}`);
    }
  }
  return problems;
}
