// @ts-check
// Shared @swc/core AST parsing, span-to-line mapping, and static property helpers
// used by guard checks (retries, test skips, Playwright browser smells, double casts,
// and config AST inspection).
import { parseSync } from "@swc/core";

const TEST_RUNNER_PACKAGES = new Set(["vite-plus/test", "vitest", "@playwright/test"]);
const FIXTURE_OR_HELPER_PATH = /(?:^|\/)(?:fixtures?|test-helpers?)(?:\.[^/]+)?\.[cm]?[jt]sx?$/;
const TEST_OR_SPEC_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const FIXTURE_OR_TESTING_IMPORT = /(?:^|\/)(?:testing|fixtures?|test-helpers?)(?:\/|\.[cm]?[jt]sx?$|$)/;

/**
 * Compute 0-based UTF-8 byte offsets where each 1-based line begins.
 * SWC `span.start` values are 1-based UTF-8 byte offsets.
 * @param {string} source
 * @returns {number[]}
 */
function computeLineStartBytes(source) {
  const buf = Buffer.from(source, "utf8");
  /** @type {number[]} */
  const starts = [0];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) starts.push(i + 1);
  }
  return starts;
}

/**
 * Convert a 1-based SWC UTF-8 byte offset into a 1-based line number.
 * @param {number[]} lineStarts
 * @param {number} spanStart
 * @returns {number}
 */
function lineForSpanStart(lineStarts, spanStart) {
  const target = Math.max(0, spanStart - 1);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

/**
 * Parse a JS/TS/JSX/TSX source string with @swc/core.
 * Returns null if the source has a syntax error (which vp check / tsc will report).
 * @param {string} file
 * @param {string} source
 * @returns {{ ast: any, lineOf: (spanStart: number) => number } | null}
 */
export function parseSource(file, source) {
  const isTs = /\.[cm]?tsx?$/.test(file);
  const isJsx = file.endsWith(".tsx") || file.endsWith(".jsx");
  let ast;
  try {
    ast = parseSync(
      source,
      isTs
        ? { syntax: "typescript", tsx: isJsx, decorators: true }
        : { syntax: "ecmascript", jsx: isJsx, decorators: true },
    );
  } catch {
    return null;
  }
  const lineStarts = computeLineStartBytes(source);
  return {
    ast,
    lineOf: (spanStart) => lineForSpanStart(lineStarts, spanStart),
  };
}

/**
 * Return the 1-based line number of an AST node.
 * @param {any} node
 * @param {(spanStart: number) => number} lineOf
 * @returns {number}
 */
export function spanLine(node, lineOf) {
  const span = node?.span ?? node?.key?.span ?? node?.value?.span;
  return typeof span?.start === "number" ? lineOf(span.start) : 1;
}

/**
 * Walk an AST node recursively, calling `visitor(node, parent)` for every AST node object.
 * @param {any} node
 * @param {(node: any, parent: any) => void} visitor
 * @param {any} [parent]
 */
export function walkAst(node, visitor, parent = null) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visitor, parent);
    return;
  }
  if (typeof node.type === "string") {
    visitor(node, parent);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "span" || value === null || typeof value !== "object") continue;
    walkAst(value, visitor, node);
  }
}

/**
 * Unwrap ParenthesisExpression wrappers around an expression AST node.
 * @param {any} node
 * @returns {any}
 */
export function unwrapParens(node) {
  let cur = node;
  while (cur && cur.type === "ParenthesisExpression") {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Unwrap ParenthesisExpression and OptionalChainingExpression wrappers.
 * @param {any} node
 * @returns {any}
 */
export function unwrapChain(node) {
  let cur = node;
  while (cur && (cur.type === "ParenthesisExpression" || cur.type === "OptionalChainingExpression")) {
    cur = cur.type === "OptionalChainingExpression" ? cur.base : cur.expression;
  }
  return cur;
}

/**
 * Unwrap ParenthesisExpression and transparent TypeScript expression wrappers
 * (`as T`, `<T>x`, `satisfies T`, `as const`, `expr!`).
 * @param {any} node
 * @returns {any}
 */
export function unwrapTypeWrappers(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "ParenthesisExpression" ||
      cur.type === "TsAsExpression" ||
      cur.type === "TsTypeAssertion" ||
      cur.type === "TsSatisfiesExpression" ||
      cur.type === "TsConstAssertion" ||
      cur.type === "TsNonNullExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Extract `(key, propNode)` entries from an `ObjectExpression`, covering both
 * `KeyValueProperty` (`{ k: v }`, `{ ["k"]: v }`) and shorthand `Identifier` (`{ k }`).
 * @param {any} objNode
 * @returns {Array<{ key: string, node: any, valueNode: any }>}
 */
export function objectPropertyEntries(objNode) {
  if (!objNode || objNode.type !== "ObjectExpression") return [];
  /** @type {Array<{ key: string, node: any, valueNode: any }>} */
  const out = [];
  for (const prop of objNode.properties ?? []) {
    if (!prop || typeof prop !== "object") continue;
    if (prop.type === "Identifier" && typeof prop.value === "string") {
      out.push({ key: prop.value, node: prop, valueNode: prop });
    } else if (prop.type === "KeyValueProperty") {
      const key = propertyNameOf(prop.key);
      if (key) out.push({ key, node: prop, valueNode: prop.value });
    }
  }
  return out;
}

/**
 * Extract a static string value from a StringLiteral, static TemplateLiteral,
 * or simple string `+` concatenation.
 * @param {any} node
 * @returns {string | null}
 */
export function staticStringValue(node) {
  const cur = unwrapParens(node);
  if (!cur || typeof cur !== "object") return null;
  if (cur.type === "StringLiteral") {
    return typeof cur.value === "string" ? cur.value : null;
  }
  if (cur.type === "TemplateLiteral" && Array.isArray(cur.expressions) && cur.expressions.length === 0) {
    return (cur.quasis ?? []).map((/** @type {any} */ q) => q?.cooked ?? q?.raw ?? "").join("");
  }
  if (cur.type === "BinaryExpression" && cur.operator === "+") {
    const left = staticStringValue(cur.left);
    const right = staticStringValue(cur.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

/**
 * Extract a static property name from an object key or member property node
 * (handles Identifier, StringLiteral, and Computed static strings/templates).
 * @param {any} node
 * @returns {string | null}
 */
export function propertyNameOf(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "Identifier" || node.type === "StringLiteral") {
    return typeof node.value === "string" ? node.value : null;
  }
  if (node.type === "Computed") {
    return staticStringValue(node.expression);
  }
  return null;
}

/**
 * Extract the static property name accessed on a MemberExpression (supporting optional chaining
 * and computed bracket access like `page["locator"]` or `` page[`locator`] ``).
 * @param {any} memberNode
 * @returns {string | null}
 */
export function memberPropertyName(memberNode) {
  const cur = unwrapChain(memberNode);
  if (!cur || cur.type !== "MemberExpression") return null;
  return propertyNameOf(cur.property);
}

/**
 * Extract the leftmost root identifier name of a MemberExpression chain, if any.
 * @param {any} memberNode
 * @returns {string | null}
 */
export function memberRootIdentifier(memberNode) {
  let cur = unwrapChain(memberNode);
  while (cur && cur.type === "MemberExpression") {
    cur = unwrapChain(cur.object);
  }
  return cur?.type === "Identifier" && typeof cur.value === "string" ? cur.value : null;
}

/**
 * Collect imported module specifiers (ESM static imports, dynamic `import("...")`,
 * and CommonJS `require("...")`) and local identifier bindings for named imports.
 * @param {any} ast
 * @returns {{ sources: Set<string>, namedLocals: Map<string, { source: string, imported: string }> }}
 */
export function collectModuleImports(ast) {
  /** @type {Set<string>} */
  const sources = new Set();
  /** @type {Map<string, { source: string, imported: string }>} */
  const namedLocals = new Map();

  for (const item of ast?.body ?? []) {
    if (item?.type === "ImportDeclaration" && typeof item.source?.value === "string") {
      const source = item.source.value;
      sources.add(source);
      for (const spec of item.specifiers ?? []) {
        if (spec?.type === "ImportSpecifier" && spec.local?.value) {
          const imported = propertyNameOf(spec.imported ?? spec.local);
          if (imported) namedLocals.set(spec.local.value, { source, imported });
        }
      }
    }
  }

  walkAst(ast, (node) => {
    if (node.type === "CallExpression") {
      if (node.callee?.type === "Import") {
        const arg = staticStringValue(node.arguments?.[0]?.expression);
        if (arg) sources.add(arg);
      } else if (node.callee?.type === "Identifier" && node.callee.value === "require") {
        const arg = staticStringValue(node.arguments?.[0]?.expression);
        if (arg) sources.add(arg);
      }
    }
  });

  return { sources, namedLocals };
}

/**
 * Check whether a file is a test file, e2e/smoke file, test fixture/helper,
 * or imports a test runner / fixture module.
 * @param {string} file
 * @param {any} ast
 * @returns {boolean}
 */
export function isTestOrHelperFile(file, ast) {
  if (
    file.startsWith("e2e/") ||
    file.startsWith("smoke/") ||
    file.startsWith("src/testing/") ||
    TEST_OR_SPEC_FILE.test(file) ||
    FIXTURE_OR_HELPER_PATH.test(file)
  ) {
    return true;
  }
  const { sources } = collectModuleImports(ast);
  for (const src of sources) {
    if (TEST_RUNNER_PACKAGES.has(src)) return true;
    if (src.startsWith(".") && FIXTURE_OR_TESTING_IMPORT.test(src)) return true;
  }
  return false;
}

/**
 * Check whether a file is a production TypeScript file under `src/`.
 * @param {string} file
 * @returns {boolean}
 */
export function isProductionSourceFile(file) {
  return (
    file.startsWith("src/") &&
    /\.[cm]?tsx?$/.test(file) &&
    !/\.d\.[cm]?ts$/.test(file) &&
    !TEST_OR_SPEC_FILE.test(file) &&
    !file.startsWith("src/testing/")
  );
}
