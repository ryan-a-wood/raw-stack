// @ts-check
// Zero skipped tests. A skipped test hides broken code or a stale requirement
// instead of fixing it or deleting it.
import { isTestOrHelperFile, parseSource, propertyNameOf, spanLine, unwrapChain, walkAst } from "./ast.js";

export const NO_SKIPS =
  "Tests don't skip: fix the failing test, or delete it if it no longer states a requirement.";

const SKIP_METHODS = new Set(["skip", "fixme", "todo", "skipIf", "runIf"]);
const SKIP_MODIFIERS = new Set(["each", "for"]);
const SKIP_FUNCTIONS = new Set(["xit", "xtest", "xdescribe"]);

/**
 * A skipped, todo, or fixme test in a test file, e2e/smoke file, test helper/fixture,
 * or file using a test runner's API. Inspected via @swc/core AST (ignoring comments/strings).
 * @param {string} file @param {string} source @returns {string[]}
 */
export function testSkipProblems(file, source) {
  const parsed = parseSource(file, source);
  if (!parsed || !isTestOrHelperFile(file, parsed.ast)) return [];
  /** @type {string[]} */
  const problems = [];
  walkAst(parsed.ast, (node) => {
    if (node.type !== "CallExpression") return;
    let cur = unwrapChain(node.callee);
    if (!cur) return;
    if (cur.type === "Identifier" && SKIP_FUNCTIONS.has(cur.value)) {
      problems.push(`${file}:${spanLine(node, parsed.lineOf)}: test skip (${cur.value}). ${NO_SKIPS}`);
      return;
    }
    /** @type {string | null} */
    let childProp = null;
    while (cur && cur.type === "MemberExpression") {
      const prop = propertyNameOf(cur.property);
      if (prop && SKIP_METHODS.has(prop)) {
        const label = childProp && SKIP_MODIFIERS.has(childProp) ? `.${prop}.${childProp}` : `.${prop}`;
        problems.push(`${file}:${spanLine(node, parsed.lineOf)}: test skip (${label}). ${NO_SKIPS}`);
        return;
      }
      childProp = prop;
      cur = unwrapChain(cur.object);
    }
  });
  return problems;
}
