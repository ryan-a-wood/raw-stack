// @ts-check
// Checks for Playwright browser tests: the usual causes of slow or flaky tests,
// and a playwright.config.ts that drops the shared settings.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  collectModuleImports,
  memberPropertyName,
  memberRootIdentifier,
  objectPropertyEntries,
  parseSource,
  propertyNameOf,
  spanLine,
  staticStringValue,
  unwrapChain,
  unwrapParens,
  unwrapTypeWrappers,
  walkAst,
} from "./ast.js";
import { NO_RETRIES } from "./retries.js";

const FIXTURE_OR_HELPER_PATH = /(?:^|\/)(?:fixtures?|test-helpers?)(?:\.[^/]+)?\.[cm]?[jt]sx?$/;
const SPEC_FILE = /\.spec\.[cm]?[jt]sx?$/;
const FIXTURE_OR_TESTING_IMPORT = /(?:^|\/)(?:testing|fixtures?|test-helpers?)(?:\/|\.[cm]?[jt]sx?$|$)/;

const ALWAYS_SELECTOR_METHODS = new Set(["$", "$$", "$eval", "$$eval"]);
const STRING_SELECTOR_METHODS = new Set(["locator"]);
const SAFE_SELECTOR_CALL_ROOTS = new Set(["console", "assert", "expect", "JSON", "Math", "Object", "Array", "String", "Number", "RegExp"]);
const SELECTOR_PREFIX = /\b(?:xpath|css)=/;

const WAIT_TIMEOUT_MSG =
  "waitForTimeout sleeps a fixed time: too short is flaky, too long is slow. Wait for what the user would see with a web-first assertion, like await expect(locator).toBeVisible().";
const WAIT_SELECTOR_MSG =
  "waitForSelector waits on a CSS selector. Use a user-facing locator and a web-first assertion.";
const CSS_OR_XPATH_MSG =
  "a CSS or XPath selector breaks when the markup changes. Use getByRole, getByLabel, getByText, or getByTestId.";

/**
 * Determine whether `file` is in Playwright browser test/helper scope.
 * Avoids false positives on unrelated calls in production `src/` files while
 * catching violations in `e2e/`, `smoke/`, `*.spec.*`, `src/testing/`, fixture/helper
 * files under `src/`, and any file importing `@playwright/test` or local fixtures.
 * @param {string} file
 * @param {any} ast
 * @returns {boolean}
 */
function isBrowserTestScope(file, ast) {
  if (
    file.startsWith("e2e/") ||
    file.startsWith("smoke/") ||
    file.startsWith("src/testing/") ||
    SPEC_FILE.test(file) ||
    FIXTURE_OR_HELPER_PATH.test(file)
  ) {
    return true;
  }
  const { sources } = collectModuleImports(ast);
  if (sources.has("@playwright/test")) return true;
  for (const src of sources) {
    if (src.startsWith(".") && FIXTURE_OR_TESTING_IMPORT.test(src)) return true;
  }
  return false;
}

/**
 * Check whether an expression AST node is a string/template literal containing `xpath=` or `css=`.
 * @param {any} expr
 * @returns {boolean}
 */
function containsSelectorEnginePrefix(expr) {
  const str = staticStringValue(expr);
  if (str !== null) return SELECTOR_PREFIX.test(str);
  const cur = unwrapParens(expr);
  if (cur?.type === "TemplateLiteral") {
    return (cur.quasis ?? []).some((/** @type {any} */ q) => SELECTOR_PREFIX.test(String(q?.cooked ?? q?.raw ?? "")));
  }
  return false;
}

/** @param {string} file @param {string} source @returns {string[]} */
export function browserTestProblems(file, source) {
  if (/(^|\/)playwright\.config\./.test(file)) return [];
  const parsed = parseSource(file, source);
  if (!parsed || !isBrowserTestScope(file, parsed.ast)) return [];

  /** @type {string[]} */
  const problems = [];

  walkAst(parsed.ast, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapChain(node.callee);
    const method = memberPropertyName(callee);
    if (!method) return;

    const line = spanLine(node, parsed.lineOf);
    if (method === "waitForTimeout") {
      problems.push(`${file}:${line}: ${WAIT_TIMEOUT_MSG}`);
      return;
    }
    if (method === "waitForSelector") {
      problems.push(`${file}:${line}: ${WAIT_SELECTOR_MSG}`);
      return;
    }
    if (ALWAYS_SELECTOR_METHODS.has(method)) {
      problems.push(`${file}:${line}: ${CSS_OR_XPATH_MSG}`);
      return;
    }
    if (STRING_SELECTOR_METHODS.has(method)) {
      const firstArg = unwrapParens(node.arguments?.[0]?.expression);
      if (staticStringValue(firstArg) !== null || firstArg?.type === "TemplateLiteral") {
        problems.push(`${file}:${line}: ${CSS_OR_XPATH_MSG}`);
        return;
      }
    }

    const rootObj = memberRootIdentifier(callee);
    if (!rootObj || !SAFE_SELECTOR_CALL_ROOTS.has(rootObj)) {
      for (const arg of node.arguments ?? []) {
        if (containsSelectorEnginePrefix(arg?.expression)) {
          problems.push(`${file}:${line}: ${CSS_OR_XPATH_MSG}`);
          break;
        }
      }
    }
  });

  return problems;
}

/** Settings rawStackPlaywright() owns: which tests run, parallelism, `.only`, and traces. */
const SHARED_KEYS = new Set([
  "fullyParallel",
  "forbidOnly",
  "testDir",
  "testMatch",
  "testIgnore",
  "grep",
  "grepInvert",
  "trace",
]);

/**
 * Check whether an AST expression represents a statically falsy value (`false`, `0`, `""`, `null`, `undefined`, `!1`, `!true`).
 * @param {any} node
 * @returns {boolean}
 */
function isFalsyLiteral(node) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "BooleanLiteral") return node.value === false;
  if (node.type === "NumericLiteral") return node.value === 0;
  if (node.type === "StringLiteral") return node.value === "";
  if (node.type === "NullLiteral") return true;
  if (node.type === "Identifier" && node.value === "undefined") return true;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const arg = unwrapParens(node.argument);
    if (arg?.type === "BooleanLiteral") return arg.value === true;
    if (arg?.type === "NumericLiteral") return arg.value !== 0;
  }
  return false;
}

/**
 * Check whether an AST expression represents an emptied `projects` value (`[]`, `null`, `undefined`, `false`).
 * @param {any} node
 * @returns {boolean}
 */
function isEmptyProjectsValue(node) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "ArrayExpression") return (node.elements ?? []).length === 0;
  return node.type === "NullLiteral" || (node.type === "Identifier" && node.value === "undefined") || (node.type === "BooleanLiteral" && node.value === false);
}

/**
 * playwright.config.ts must spread rawStackPlaywright() and leave its settings alone.
 * Playwright would read any other playwright.config.* instead, unchecked.
 * @param {string} root @returns {string[]}
 */
export function playwrightConfigProblems(root) {
  const problems = readdirSync(root)
    .filter((f) => /^playwright\.config\.(?:[cm]?[jt]s|[cm]ts)$/.test(f) && f !== "playwright.config.ts")
    .map((f) => `${f}: name the Playwright config playwright.config.ts, so the guard checks it.`);
  const path = join(root, "playwright.config.ts");
  if (!existsSync(path)) return problems;

  const text = readFileSync(path, "utf8");
  const parsed = parseSource("playwright.config.ts", text);
  if (!parsed) {
    problems.push("playwright.config.ts couldn't be parsed.");
    return problems;
  }

  const { namedLocals } = collectModuleImports(parsed.ast);
  /** @type {Set<string>} */
  const pwCalleeNames = new Set();
  for (const [local, info] of namedLocals.entries()) {
    if (info.source === "raw-stack/playwright" && info.imported === "rawStackPlaywright") {
      pwCalleeNames.add(local);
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

  /** @param {any} node @returns {any} */
  const resolveExpr = (node) => {
    /** @type {Set<string>} */
    const seen = new Set();
    let cur = unwrapTypeWrappers(node);
    while (cur?.type === "Identifier" && bindings.has(cur.value) && !seen.has(cur.value)) {
      seen.add(cur.value);
      cur = unwrapTypeWrappers(bindings.get(cur.value));
    }
    return cur;
  };

  /** @param {any} node @returns {boolean} */
  const isRawStackPlaywrightCall = (node) => {
    const cur = resolveExpr(node);
    return cur?.type === "CallExpression" && cur.callee?.type === "Identifier" && pwCalleeNames.has(cur.callee.value);
  };

  let hasSpread = false;
  let reportedCiFalse = false;
  /** @type {Set<string>} */
  const reportedSharedKeys = new Set();
  let reportedRetries = false;
  let reportedEmptyProjects = false;

  walkAst(parsed.ast, (node) => {
    if (node.type === "SpreadElement" && isRawStackPlaywrightCall(node.arguments ?? node.argument)) {
      hasSpread = true;
    }

    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      pwCalleeNames.has(node.callee.value)
    ) {
      const arg0 = resolveExpr(node.arguments?.[0]?.expression);
      if (arg0?.type === "ObjectExpression" && !reportedCiFalse) {
        for (const { key, valueNode } of objectPropertyEntries(arg0)) {
          if (key === "ci" && isFalsyLiteral(resolveExpr(valueNode))) {
            reportedCiFalse = true;
            problems.push(
              'playwright.config.ts passes { ci: false } to rawStackPlaywright(), which disables CI WebKit coverage and forbidOnly. Remove "ci".',
            );
            break;
          }
        }
      }
    }

    if (node.type === "ObjectExpression") {
      for (const prop of node.properties ?? []) {
        if (!prop || typeof prop !== "object") continue;
        const key =
          prop.type === "Identifier"
            ? prop.value
            : prop.type === "KeyValueProperty" ||
                prop.type === "MethodProperty" ||
                prop.type === "GetterProperty" ||
                prop.type === "SetterProperty"
              ? propertyNameOf(prop.key)
              : null;
        if (!key) continue;

        if (SHARED_KEYS.has(key) && !reportedSharedKeys.has(key)) {
          reportedSharedKeys.add(key);
          problems.push(`playwright.config.ts sets "${key}". raw-stack sets it. Remove it.`);
        } else if (key === "retries" && !reportedRetries) {
          reportedRetries = true;
          problems.push(`playwright.config.ts sets "retries". ${NO_RETRIES}`);
        } else if (key === "projects" && (prop.type === "KeyValueProperty" || prop.type === "Identifier") && !reportedEmptyProjects) {
          const valNode = prop.type === "KeyValueProperty" ? prop.value : prop;
          if (isEmptyProjectsValue(resolveExpr(valNode))) {
            reportedEmptyProjects = true;
            problems.push('playwright.config.ts empties "projects". Keep rawStackPlaywright().projects.');
          }
        }
      }
    }
  });

  if (!hasSpread) {
    problems.push(
      'playwright.config.ts must spread ...rawStackPlaywright() from "raw-stack/playwright" into defineConfig.',
    );
  }

  return problems;
}
