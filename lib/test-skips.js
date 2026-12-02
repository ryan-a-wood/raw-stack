// @ts-check
// Zero skipped tests. A skipped test hides broken code or a stale requirement
// instead of fixing it or deleting it.
import { TEST_API } from "./retries.js";

export const NO_SKIPS =
  "Tests don't skip: fix the failing test, or delete it if it no longer states a requirement.";

/** `.skip(`, `.fixme(`, `.todo(`, `.skipIf(`, `.runIf(` (including `.each(` / `.for(`), and `xit`/`xtest`/`xdescribe(`. */
const TEST_SKIP = /(\.(?:skip|fixme|todo|skipIf|runIf)(?:\.(?:each|for))?|\b(?:xit|xtest|xdescribe))\s*\(/;

/**
 * A skipped, todo, or fixme test in a file that uses a test runner's API.
 * @param {string} file @param {string} source @returns {string[]}
 */
export function testSkipProblems(file, source) {
  if (!TEST_API.test(source)) return [];
  return source.split("\n").flatMap((line, i) => {
    const hit = TEST_SKIP.exec(line);
    return hit ? [`${file}:${i + 1}: test skip (${hit[1]}). ${NO_SKIPS}`] : [];
  });
}
