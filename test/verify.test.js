// @ts-check
// Tests for raw-stack verify modes (--checks, --browser, --full), CLI flag
// validation, sequencing (Playwright after checks), and browser-test skip env vars.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { guard } from "../lib/guard.js";
import { testConfigProblems } from "../lib/test-config.js";
import { browserTestsOffForThisRun, verifyBrowser, verifyChanged, verifyChecks, verifyFull } from "../lib/verify.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(REPO_ROOT, "bin", "raw-stack.js");
const TEMPLATE_WORKFLOW = readFileSync(join(REPO_ROOT, "template", ".github", "workflows", "verify.yml"), "utf8");

/**
 * @param {{
 *   playwright?: boolean,
 *   vpDelayMs?: number,
 *   vpFailSubcommand?: string,
 *   playwrightFail?: boolean,
 * }} [options]
 */
function createFakeProject({ playwright = false, vpDelayMs = 0, vpFailSubcommand = "", playwrightFail = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "raw-stack-verify-"));
  const logFile = join(root, "events.log");

  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  symlinkSync(REPO_ROOT, join(root, "node_modules", "raw-stack"), "dir");

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fake-app", type: "module", scripts: { verify: "raw-stack verify --full" } }, null, 2),
  );
  writeFileSync(join(root, "src", "main.ts"), "export const answer = 42;\n");
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ extends: "raw-stack/tsconfig.json" }, null, 2));
  writeFileSync(
    join(root, "vite.config.ts"),
    'import { rawStack } from "raw-stack/vite";\nexport default { ...rawStack() };\n',
  );
  writeFileSync(
    join(root, ".dependency-cruiser.cjs"),
    'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser") };\n',
  );
  writeFileSync(join(root, ".github", "workflows", "verify.yml"), TEMPLATE_WORKFLOW);

  if (playwright) {
    writeFileSync(
      join(root, "playwright.config.ts"),
      'import { rawStackPlaywright } from "raw-stack/playwright";\nexport default { ...rawStackPlaywright() };\n',
    );
  }

  const fakeVp = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const tag = args.join(" ");
const runs = process.env.RAW_STACK_PROPERTY_RUNS ?? "";
appendFileSync(${JSON.stringify(logFile)}, \`start:vp \${tag} runs=\${runs}\\n\`);
const delay = ${vpDelayMs};
if (delay > 0) await new Promise((r) => setTimeout(r, delay));
appendFileSync(${JSON.stringify(logFile)}, \`end:vp \${tag}\\n\`);
if (${JSON.stringify(vpFailSubcommand)} && args[0] === ${JSON.stringify(vpFailSubcommand)}) {
  console.error("simulated vp failure");
  process.exit(1);
}
`;
  const vpPath = join(root, "node_modules", ".bin", "vp");
  writeFileSync(vpPath, fakeVp);
  chmodSync(vpPath, 0o755);

  const fakePlaywright = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const tag = args.join(" ");
appendFileSync(${JSON.stringify(logFile)}, \`start:playwright \${tag}\\n\`);
appendFileSync(${JSON.stringify(logFile)}, \`end:playwright \${tag}\\n\`);
if (${JSON.stringify(playwrightFail)}) {
  console.error("simulated playwright failure");
  process.exit(1);
}
`;
  const pwPath = join(root, "node_modules", ".bin", "playwright");
  writeFileSync(pwPath, fakePlaywright);
  chmodSync(pwPath, 0o755);

  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });

  return {
    root,
    events: () => (readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)),
    hasEvents: () => {
      try {
        return readFileSync(logFile, "utf8").trim().length > 0;
      } catch {
        return false;
      }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** @param {string} cwd @param {string[]} args @param {Record<string, string | undefined>} [env] */
function runCli(cwd, args, env = {}) {
  const merged = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env: merged,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = /** @type {{ status?: number, stdout?: string, stderr?: string }} */ (err);
    return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("browser tests off on PRs", () => {
  test("skips them on a PR run when off", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_PR_BROWSER_TESTS: "off", GITHUB_EVENT_NAME: "pull_request" }), true);
  });

  test("runs them on the push to main even when off", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_PR_BROWSER_TESTS: "off", GITHUB_EVENT_NAME: "push" }), false);
  });

  test("runs them locally, outside CI, even when off", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_PR_BROWSER_TESTS: "off" }), false);
  });

  test("runs them on PRs by default", () => {
    assert.equal(browserTestsOffForThisRun({ GITHUB_EVENT_NAME: "pull_request" }), false);
  });

  test("skips them on the push to main when main is off", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_MAIN_BROWSER_TESTS: "off", GITHUB_EVENT_NAME: "push" }), true);
  });

  test("runs them on PRs when only main is off", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_MAIN_BROWSER_TESTS: "off", GITHUB_EVENT_NAME: "pull_request" }), false);
  });

  test("runs them locally when main is off", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_MAIN_BROWSER_TESTS: "off" }), false);
  });

  test("runs them for any other value", () => {
    assert.equal(browserTestsOffForThisRun({ RAW_STACK_PR_BROWSER_TESTS: "false", GITHUB_EVENT_NAME: "pull_request" }), false);
  });
});

describe("verify split modes and sequencing", () => {
  test("verifyChecks runs non-browser checks at 1000 property runs and skips Playwright", async () => {
    const project = createFakeProject({ playwright: true });
    try {
      const steps = await verifyChecks(project.root);
      assert.equal(steps.every((s) => s.ok), true, steps.map((s) => `${s.label}: ${s.output}`).join("\n"));
      assert.deepEqual(
        steps.map((s) => s.label),
        ["vp check", "vp test unit (1000 property runs)", "vp test e2e", "dependency-cruiser", "guard", "health"],
      );
      const events = project.events();
      assert.ok(events.some((e) => e === "start:vp check runs="));
      assert.ok(events.some((e) => e === "start:vp test run --project unit --update=none runs=1000"));
      assert.ok(events.some((e) => e === "start:vp test run --project e2e --update=none runs="));
      assert.ok(!events.some((e) => e.includes("playwright")), `unexpected playwright event: ${events.join("\n")}`);
    } finally {
      project.cleanup();
    }
  });

  test("verifyBrowser skips cleanly with a message when playwright.config.ts does not exist", async () => {
    const project = createFakeProject({ playwright: false });
    try {
      const steps = await verifyBrowser(project.root);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]?.ok, true);
      assert.match(steps[0]?.label ?? "", /skipped.*playwright\.config\.ts/i);
      assert.equal(project.hasEvents(), false);
    } finally {
      project.cleanup();
    }
  });

  test("verifyBrowser runs only Playwright when playwright.config.ts exists", async () => {
    const project = createFakeProject({ playwright: true });
    try {
      const steps = await verifyBrowser(project.root);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]?.ok, true);
      assert.equal(steps[0]?.label, "playwright test");
      const events = project.events();
      assert.deepEqual(events, ["start:playwright test", "end:playwright test"]);
    } finally {
      project.cleanup();
    }
  });

  test("verifyBrowser respects RAW_STACK_PR_BROWSER_TESTS=off and RAW_STACK_MAIN_BROWSER_TESTS=off", () => {
    const project = createFakeProject({ playwright: true });
    try {
      const prRes = runCli(project.root, ["verify", "--browser"], {
        GITHUB_EVENT_NAME: "pull_request",
        RAW_STACK_PR_BROWSER_TESTS: "off",
        RAW_STACK_MAIN_BROWSER_TESTS: undefined,
      });
      assert.equal(prRes.status, 0, prRes.stderr || prRes.stdout);
      assert.match(prRes.stdout, /playwright test skipped on this PR/);
      assert.equal(project.hasEvents(), false);

      const pushRes = runCli(project.root, ["verify", "--browser"], {
        GITHUB_EVENT_NAME: "push",
        RAW_STACK_MAIN_BROWSER_TESTS: "off",
        RAW_STACK_PR_BROWSER_TESTS: undefined,
      });
      assert.equal(pushRes.status, 0, pushRes.stderr || pushRes.stdout);
      assert.match(pushRes.stdout, /playwright test skipped on this push/);
      assert.equal(project.hasEvents(), false);
    } finally {
      project.cleanup();
    }
  });

  test("verifyBrowser fails when Playwright exits non-zero", async () => {
    const project = createFakeProject({ playwright: true, playwrightFail: true });
    try {
      const steps = await verifyBrowser(project.root);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]?.ok, false);
      assert.match(steps[0]?.output ?? "", /simulated playwright failure/);
    } finally {
      project.cleanup();
    }
  });

  test("verifyFull runs checks first and starts Playwright strictly after checks complete", async () => {
    const project = createFakeProject({ playwright: true, vpDelayMs: 60 });
    try {
      const steps = await verifyFull(project.root);
      assert.equal(steps.every((s) => s.ok), true, steps.map((s) => `${s.label}: ${s.output}`).join("\n"));
      assert.deepEqual(
        steps.map((s) => s.label),
        ["vp check", "vp test unit (1000 property runs)", "vp test e2e", "dependency-cruiser", "guard", "health", "playwright test"],
      );
      const events = project.events();
      const pwStart = events.indexOf("start:playwright test");
      assert.ok(pwStart > 0, `expected playwright start event: ${events.join("\n")}`);
      const vpEnds = events
        .map((line, idx) => ({ line, idx }))
        .filter(({ line }) => line.startsWith("end:vp "));
      assert.equal(vpEnds.length, 3);
      for (const { line, idx } of vpEnds) {
        assert.ok(idx < pwStart, `expected ${line} (at ${idx}) before start:playwright test (at ${pwStart})`);
      }
    } finally {
      project.cleanup();
    }
  });

  test("verifyFull without playwright.config.ts runs only the 6 checks", async () => {
    const project = createFakeProject({ playwright: false });
    try {
      const steps = await verifyFull(project.root);
      assert.equal(steps.every((s) => s.ok), true);
      assert.deepEqual(
        steps.map((s) => s.label),
        ["vp check", "vp test unit (1000 property runs)", "vp test e2e", "dependency-cruiser", "guard", "health"],
      );
    } finally {
      project.cleanup();
    }
  });

  test("verifyFull reports failing checks cleanly and still finishes the full report", async () => {
    const project = createFakeProject({ playwright: true, vpFailSubcommand: "check" });
    try {
      const steps = await verifyFull(project.root);
      assert.equal(steps.find((s) => s.label === "vp check")?.ok, false);
      assert.equal(steps.find((s) => s.label === "playwright test")?.ok, true);
    } finally {
      project.cleanup();
    }
  });
});

describe("raw-stack verify CLI flags", () => {
  test("runs --checks and --browser cleanly from CLI", () => {
    const project = createFakeProject({ playwright: false });
    try {
      const checks = runCli(project.root, ["verify", "--checks"]);
      assert.equal(checks.status, 0, checks.stderr || checks.stdout);
      assert.match(checks.stdout, /pass {2}vp check/);
      assert.match(checks.stdout, /pass {2}guard/);

      const browser = runCli(project.root, ["verify", "--browser"]);
      assert.equal(browser.status, 0, browser.stderr || browser.stdout);
      assert.match(browser.stdout, /playwright test skipped \(no playwright\.config\.ts\)/);
    } finally {
      project.cleanup();
    }
  });

  test("rejects unknown verify options with exit code 2", () => {
    const project = createFakeProject();
    try {
      const res = runCli(project.root, ["verify", "--bogus"]);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /unknown option.*--bogus/i);
      assert.match(res.stderr, /usage: raw-stack verify \[--full \| --checks \| --browser\]/);
    } finally {
      project.cleanup();
    }
  });

  for (const flags of [
    ["--full", "--checks"],
    ["--checks", "--browser"],
    ["--full", "--browser"],
  ]) {
    test(`rejects conflicting verify options (${flags.join(" ")}) with exit code 2`, () => {
      const project = createFakeProject();
      try {
        const res = runCli(project.root, ["verify", ...flags]);
        assert.equal(res.status, 2);
        assert.match(res.stderr, /conflicting options/i);
        assert.match(res.stderr, /usage: raw-stack verify \[--full \| --checks \| --browser\]/);
      } finally {
        project.cleanup();
      }
    });
  }
});

/**
 * Write a set of relative files into a fake project root.
 * @param {string} root
 * @param {Record<string, string>} files
 */
function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
}

describe("strict module health enforcement in raw-stack verify", () => {

  test("fails both verifyChanged and verifyChecks on unused value export, >20 prod files, >25 exports, and >50% sibling fan-out (>=6 siblings)", async () => {
    // 1. Unused value export (including test-only value export)
    const pUnused = createFakeProject();
    try {
      writeFiles(pUnused.root, {
        "src/main.ts": 'import { live } from "./modules/a/index.ts";\nconsole.log(live());\n',
        "src/modules/a/index.ts": "export const live = () => 1;\nexport const dead = () => 2;\n",
      });
      const changed = await verifyChanged(pUnused.root);
      const checks = await verifyChecks(pUnused.root);
      assert.equal(changed.find((s) => s.label === "health")?.ok, false);
      assert.match(changed.find((s) => s.label === "health")?.output ?? "", /unused-exports.*dead/);
      assert.equal(checks.find((s) => s.label === "health")?.ok, false);
      const cliRes = runCli(pUnused.root, ["verify"]);
      assert.equal(cliRes.status, 1);
      assert.match(cliRes.stdout, /FAIL {2}health/);
    } finally {
      pUnused.cleanup();
    }

    // 2. >20 prod files in a unit
    const pFiles = createFakeProject();
    try {
      /** @type {Record<string, string>} */
      const f = {
        "src/main.ts": 'import { run } from "./modules/big/index.ts";\nconsole.log(run());\n',
      };
      const imports = [];
      for (let i = 1; i <= 20; i++) {
        f[`src/modules/big/f${i}.ts`] = `export const v${i} = ${i};\n`;
        imports.push(`import { v${i} } from "./f${i}.ts";`);
      }
      f["src/modules/big/index.ts"] = `${imports.join("\n")}\nexport const run = () => ${Array.from({ length: 20 }, (_, i) => `v${i + 1}`).join(" + ")};\n`;
      writeFiles(pFiles.root, f);
      const checks = await verifyChecks(pFiles.root);
      assert.equal(checks.find((s) => s.label === "health")?.ok, false);
      assert.match(checks.find((s) => s.label === "health")?.output ?? "", /prod-files.*21 prod files/);
    } finally {
      pFiles.cleanup();
    }

    // 3. >25 exports on an entrypoint
    const pExports = createFakeProject();
    try {
      const exports = Array.from({ length: 26 }, (_, i) => `export const e${i + 1} = ${i + 1};`).join("\n");
      writeFiles(pExports.root, {
        "src/main.ts": 'import * as wide from "./modules/wide/index.ts";\nconsole.log(wide);\n',
        "src/modules/wide/index.ts": `${exports}\n`,
      });
      const checks = await verifyChecks(pExports.root);
      assert.equal(checks.find((s) => s.label === "health")?.ok, false);
      assert.match(checks.find((s) => s.label === "health")?.output ?? "", /index-exports.*26 exports/);
    } finally {
      pExports.cleanup();
    }

    // 4. >50% top-level sibling fan-out when >= 6 siblings exist
    const pFanOut = createFakeProject();
    try {
      writeFiles(pFanOut.root, {
        "src/main.ts":
          'import { hub } from "./modules/hub/index.ts";\nimport { m1 } from "./modules/m1/index.ts";\nimport { m2 } from "./modules/m2/index.ts";\nimport { m3 } from "./modules/m3/index.ts";\nimport { m4 } from "./modules/m4/index.ts";\nimport { m5 } from "./modules/m5/index.ts";\nimport { m6 } from "./modules/m6/index.ts";\nconsole.log(hub(), m1, m2, m3, m4, m5, m6);\n',
        "src/modules/hub/index.ts":
          'import { m1 } from "../m1/index.ts";\nimport { m2 } from "../m2/index.ts";\nimport { m3 } from "../m3/index.ts";\nimport { m4 } from "../m4/index.ts";\nexport const hub = () => m1 + m2 + m3 + m4;\n',
        "src/modules/m1/index.ts": "export const m1 = 1;\n",
        "src/modules/m2/index.ts": "export const m2 = 2;\n",
        "src/modules/m3/index.ts": "export const m3 = 3;\n",
        "src/modules/m4/index.ts": "export const m4 = 4;\n",
        "src/modules/m5/index.ts": "export const m5 = 5;\n",
        "src/modules/m6/index.ts": "export const m6 = 6;\n",
      });
      const checks = await verifyChecks(pFanOut.root);
      assert.equal(checks.find((s) => s.label === "health")?.ok, false);
      assert.match(checks.find((s) => s.label === "health")?.output ?? "", /sibling-fan-out.*4\/6/);
    } finally {
      pFanOut.cleanup();
    }
  });

  test("passes verifyChanged and verifyChecks on a 4-module app (importing 3 siblings), signature-referenced exported types, and *.property.test.ts importing internal files", async () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        "src/main.ts":
          'import { createPointsService } from "./modules/points/index.ts";\nimport { b } from "./modules/b/index.ts";\nimport { c } from "./modules/c/index.ts";\nimport { d } from "./modules/d/index.ts";\nconsole.log(createPointsService(), b(), c(), d());\n',
        "src/modules/points/pure.ts": "export const add = (x: number, y: number) => x + y;\n",
        "src/modules/points/index.ts": [
          'import { b } from "../b/index.ts";',
          'import { c } from "../c/index.ts";',
          'import { d } from "../d/index.ts";',
          'import { add } from "./pure.ts";',
          "export interface PointSummary { total: number; }",
          "export interface PointsService { since(date: Date): PointSummary; }",
          "export function createPointsService(): PointsService { return { since: () => ({ total: add(b() + c(), d()) }) }; }",
        ].join("\n"),
        "src/modules/points/points.property.test.ts":
          'import { add } from "./pure.ts";\nconsole.log(add(1, 2));\n',
        "src/modules/b/index.ts": "export const b = () => 1;\n",
        "src/modules/c/index.ts": "export const c = () => 2;\n",
        "src/modules/d/index.ts": "export const d = () => 3;\n",
      });

      const changed = await verifyChanged(project.root);
      assert.equal(changed.every((s) => s.ok), true, changed.map((s) => `${s.label}: ${s.output}`).join("\n"));

      const checks = await verifyChecks(project.root);
      assert.equal(checks.every((s) => s.ok), true, checks.map((s) => `${s.label}: ${s.output}`).join("\n"));
    } finally {
      project.cleanup();
    }
  });

  test("verifyChecks catches transitive runtime node:* imports from client files while allowing type-only node:* imports", async () => {
    // 1. Transitive runtime import: client.tsx -> bridge/index.ts -> node:fs -> FAILS
    const bad = createFakeProject();
    try {
      writeFiles(bad.root, {
        "src/main.ts": 'import { hasFs } from "./modules/bridge/index.ts";\nconsole.log(hasFs());\n',
        "src/browser.tsx": 'import { view } from "./modules/feat/client.tsx";\nconsole.log(view());\n',
        "src/modules/bridge/index.ts": 'import { existsSync } from "node:fs";\nexport const hasFs = () => existsSync(".");\n',
        "src/modules/feat/client.tsx": 'import { hasFs } from "../bridge/index.ts";\nexport const view = () => hasFs();\n',
      });
      const checks = await verifyChecks(bad.root);
      const dc = checks.find((s) => s.label === "dependency-cruiser");
      assert.equal(dc?.ok, false);
      assert.match(dc?.output ?? "", /client-no-node: src\/modules\/feat\/client\.tsx -> fs \(via src\/modules\/bridge\/index\.ts\)/);
    } finally {
      bad.cleanup();
    }

    // 2. Direct & transitive type-only node:* imports from client files -> PASSES
    const good = createFakeProject();
    try {
      writeFiles(good.root, {
        "src/main.ts": 'import { label } from "./modules/ui/index.ts";\nconsole.log(label());\n',
        "src/browser.tsx": 'import { view } from "./modules/feat/client.tsx";\nconsole.log(view());\n',
        "src/modules/ui/index.ts": 'import type { Readable } from "node:stream";\nexport type UiStream = Readable;\nexport const label = () => "ok";\n',
        "src/modules/feat/client.tsx":
          'import type { PathLike } from "node:fs";\nimport { label, type UiStream } from "../ui/index.ts";\nexport type ClientTypes = [PathLike, UiStream];\nexport const view = (_t?: ClientTypes) => label();\n',
      });
      const checks = await verifyChecks(good.root);
      assert.equal(checks.every((s) => s.ok), true, checks.map((s) => `${s.label}: ${s.output}`).join("\n"));
    } finally {
      good.cleanup();
    }
  });
});

describe("guard enforcement via CLI: workflow tampering, test skips, and oxfmt-ignore", () => {
  test("fails raw-stack guard and raw-stack verify when package.json verify script is tampered", () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        "package.json": JSON.stringify({ name: "fake-app", type: "module", scripts: { verify: "true" } }, null, 2),
      });
      const guardRes = runCli(project.root, ["guard"]);
      assert.equal(guardRes.status, 1);
      assert.match(guardRes.stderr, /package\.json script "verify" must be "raw-stack verify --full"/);

      const verifyRes = runCli(project.root, ["verify"]);
      assert.equal(verifyRes.status, 1);
      assert.match(verifyRes.stdout, /FAIL {2}guard/);
      assert.match(verifyRes.stdout, /package\.json script "verify" must be "raw-stack verify --full"/);

      const checksRes = runCli(project.root, ["verify", "--checks"]);
      assert.equal(checksRes.status, 1);
      assert.match(checksRes.stdout, /FAIL {2}guard/);
    } finally {
      project.cleanup();
    }
  });

  test("fails raw-stack guard when verify.yml disables both browser flags or uses if: false", () => {
    const dualOff = createFakeProject();
    try {
      const badWorkflow = TEMPLATE_WORKFLOW.replace(
        '# env:\n#   RAW_STACK_PR_BROWSER_TESTS: "off"\n#   RAW_STACK_MAIN_BROWSER_TESTS: "off"\n',
        'env:\n  RAW_STACK_PR_BROWSER_TESTS: "off"\n  RAW_STACK_MAIN_BROWSER_TESTS: "off"\n',
      );
      writeFiles(dualOff.root, { ".github/workflows/verify.yml": badWorkflow });
      const res = runCli(dualOff.root, ["guard"]);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /RAW_STACK_PR_BROWSER_TESTS and RAW_STACK_MAIN_BROWSER_TESTS/);
    } finally {
      dualOff.cleanup();
    }

    const ifFalse = createFakeProject();
    try {
      const badWorkflow = TEMPLATE_WORKFLOW.replace("  verify:\n", "  verify:\n    if: false\n");
      writeFiles(ifFalse.root, { ".github/workflows/verify.yml": badWorkflow });
      const res = runCli(ifFalse.root, ["guard"]);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /"if: false" disables a CI job or step/);
    } finally {
      ifFalse.cleanup();
    }
  });

  test("fails raw-stack guard on banned test-skip patterns across test runners and on oxfmt-ignore", () => {
    const skipPatterns = [
      ["dot-skip", 'test.skip("a", () => {});'],
      ["it-skip", 'it.skip("a", () => {});'],
      ["describe-skip", 'describe.skip("a", () => {});'],
      ["test-fixme", 'test.fixme("a", () => {});'],
      ["it-todo", 'it.todo("a");'],
      ["describe-skipIf", 'describe.skipIf(true)("a", () => {});'],
      ["test-runIf", 'test.runIf(false)("a", () => {});'],
      ["xit", 'xit("a", () => {});'],
      ["xtest", 'xtest("a", () => {});'],
      ["xdescribe", 'xdescribe("a", () => {});'],
    ];

    for (const runner of ["vite-plus/test", "vitest", "@playwright/test"]) {
      for (const [label, snippet] of skipPatterns) {
        const project = createFakeProject();
        try {
          const rel = runner === "@playwright/test" ? "e2e/bad.spec.ts" : "src/bad.test.ts";
          writeFiles(project.root, {
            [rel]: `import { describe, it, test } from "${runner}";\n${snippet}\n`,
          });
          const res = runCli(project.root, ["guard"]);
          assert.equal(res.status, 1, `expected guard failure for ${runner} ${label}`);
          assert.match(res.stderr, /test skip/, `expected test skip message for ${runner} ${label}: ${res.stderr}`);
        } finally {
          project.cleanup();
        }
      }
    }

    const oxfmt = createFakeProject();
    try {
      writeFiles(oxfmt.root, {
        "src/formatted.ts": "// oxfmt-ignore\nexport const x = [1,2,3];\n",
      });
      const res = runCli(oxfmt.root, ["guard"]);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /suppression comment \(oxfmt-ignore\)/);
    } finally {
      oxfmt.cleanup();
    }
  });

  test("does not falsely fail non-test files with .skip()/.todo() or valid test files", () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        "src/helper.ts": [
          "export const query = { skip: (n: number) => n };",
          "export const list = { todo: () => [] as string[] };",
          "export const run = () => [query.skip(1), list.todo()];",
        ].join("\n"),
        "src/app.test.ts": 'import { expect, test } from "vite-plus/test";\ntest("works", () => expect(1).toBe(1));\n',
        "e2e/app.spec.ts": 'import { expect, test } from "@playwright/test";\ntest("loads", async ({ page }) => { await expect(page).toHaveTitle(/App/); });\n',
      });
      const res = runCli(project.root, ["guard"]);
      assert.equal(res.status, 0, res.stderr || res.stdout);
    } finally {
      project.cleanup();
    }
  });
});

describe("vite.config.ts resolved lint, fmt, staged, and non-.ts config guards", () => {
  test("rejects weakened/removed lint plugins, categories, typeAware/typeCheck, shared rules, overrides, and ignorePatterns", async () => {
    const cases = [
      [
        "removed-plugin",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, plugins: ["typescript"] } };\n',
        /removes required lint plugin/,
      ],
      [
        "changed-category",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, categories: { ...base.lint.categories, correctness: "warn" } } };\n',
        /changes lint category "correctness"/,
      ],
      [
        "disabled-typeAware",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, options: { ...base.lint.options, typeAware: false } } };\n',
        /disables lint "options\.typeAware"/,
      ],
      [
        "disabled-typeCheck",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, options: { ...base.lint.options, typeCheck: false } } };\n',
        /disables lint "options\.typeCheck"/,
      ],
      [
        "weakened-rule",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, rules: { ...base.lint.rules, "typescript/no-explicit-any": "off" } } };\n',
        /weakens or removes shared lint rule "typescript\/no-explicit-any"/,
      ],
      [
        "weakened-in-override",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, overrides: [...(base.lint.overrides ?? []), { files: ["src/**"], rules: { "eslint/max-lines": "warn" } }] } };\n',
        /weakens shared lint rule "eslint\/max-lines" in lint\.overrides/,
      ],
      [
        "override-touches-plugins",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, overrides: [...(base.lint.overrides ?? []), { files: ["src/**"], plugins: ["oxc"] }] } };\n',
        /weakens lint plugins, categories, or options in lint\.overrides/,
      ],
      [
        "override-touches-categories",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, overrides: [...(base.lint.overrides ?? []), { files: ["src/**"], categories: { correctness: "off" } }] } };\n',
        /weakens lint plugins, categories, or options in lint\.overrides/,
      ],
      [
        "override-touches-options",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, overrides: [...(base.lint.overrides ?? []), { files: ["src/**"], options: { typeCheck: false } }] } };\n',
        /weakens lint plugins, categories, or options in lint\.overrides/,
      ],
      [
        "lint-ignore-hiding-src",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, ignorePatterns: ["dist/**", "src/**"] } };\n',
        /lint "ignorePatterns" \(src\/\*\*\) hides src\/ or e2e\//,
      ],
      [
        "lint-ignore-real-module",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, ignorePatterns: ["dist/**", "src/modules/greeting/**"] } };\n',
        /lint "ignorePatterns" \(src\/modules\/greeting\/\*\*\) hides src\/ or e2e\//,
      ],
    ];

    for (const [label, content, expected] of cases) {
      const project = createFakeProject();
      try {
        writeFiles(project.root, {
          "src/modules/greeting/index.ts": 'export const greet = () => "hi";\n',
          "vite.config.ts": /** @type {string} */ (content),
        });
        const problems = await testConfigProblems(project.root);
        assert.ok(
          problems.some((p) => /** @type {RegExp} */ (expected).test(p)),
          `expected ${String(expected)} for ${String(label)}, got: ${JSON.stringify(problems)}`,
        );
      } finally {
        project.cleanup();
      }
    }
  });

  test("rejects weakened/removed fmt and staged settings, and rejects non-.ts root vite configs", async () => {
    const cases = [
      [
        "missing-fmt",
        'import { rawStack } from "raw-stack/vite";\nconst { fmt: _fmt, ...rest } = rawStack();\nexport default { ...rest };\n',
        /removes or disables "fmt"/,
      ],
      [
        "fmt-ignore-hiding-e2e",
        'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, fmt: { ...base.fmt, ignorePatterns: ["e2e/**"] } };\n',
        /fmt "ignorePatterns" \(e2e\/\*\*\) hides src\/ or e2e\//,
      ],
      [
        "missing-staged",
        'import { rawStack } from "raw-stack/vite";\nconst { staged: _staged, ...rest } = rawStack();\nexport default { ...rest };\n',
        /removes or disables "staged"/,
      ],
      [
        "staged-missing-guard",
        'import { rawStack } from "raw-stack/vite";\nexport default { ...rawStack(), staged: { "*": ["vp check --fix"] } };\n',
        /removes "raw-stack guard" from staged "\*" hooks/,
      ],
      [
        "staged-missing-vp-check",
        'import { rawStack } from "raw-stack/vite";\nexport default { ...rawStack(), staged: { "*": ["raw-stack guard"] } };\n',
        /removes "vp check --fix" from staged "\*" hooks/,
      ],
    ];

    for (const [label, content, expected] of cases) {
      const project = createFakeProject();
      try {
        writeFiles(project.root, { "vite.config.ts": /** @type {string} */ (content) });
        const problems = await testConfigProblems(project.root);
        assert.ok(
          problems.some((p) => /** @type {RegExp} */ (expected).test(p)),
          `expected ${String(expected)} for ${String(label)}, got: ${JSON.stringify(problems)}`,
        );
      } finally {
        project.cleanup();
      }
    }

    for (const badFile of ["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.mts", "vite.config.cts"]) {
      const project = createFakeProject();
      try {
        writeFiles(project.root, { [badFile]: "export default {};\n" });
        const problems = await testConfigProblems(project.root);
        assert.ok(
          problems.some((p) => p.includes(`${badFile}: name the Vite config vite.config.ts`)),
          `expected non-.ts error for ${badFile}, got: ${JSON.stringify(problems)}`,
        );
      } finally {
        project.cleanup();
      }
    }
  });

  test("allows valid vite.config.ts extensions adding extra lint plugins, extra rules, custom overrides, and safe ignorePatterns", async () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        "vite.config.ts": `import { rawStack } from "raw-stack/vite";
const base = rawStack();
export default {
  ...base,
  lint: {
    ...base.lint,
    plugins: [...(base.lint.plugins ?? []), "react"],
    ignorePatterns: [...(base.lint.ignorePatterns ?? []), "generated/**"],
    rules: {
      ...base.lint.rules,
      "unicorn/no-null": "error",
    },
    overrides: [
      ...(base.lint.overrides ?? []),
      { files: ["scripts/**"], rules: { "unicorn/no-null": "off" } },
    ],
  },
  test: {
    ...base.test,
    testTimeout: 10000,
  },
};
`,
      });
      assert.deepEqual(guard(project.root, []), []);
      assert.deepEqual(await testConfigProblems(project.root), []);
    } finally {
      project.cleanup();
    }
  });
});

describe(".dependency-cruiser.cjs and tsconfig.json guards", () => {
  test("rejects .dependency-cruiser.cjs weakening shared rules, mutating base config, hiding src/, changing parser, or failing to load", () => {
    const cases = [
      [
        "redefine-shared-rule",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), forbidden: [{ name: "e2e-no-src", severity: "ignore", from: {}, to: {} }] };\n',
        /redefines the shared rule "e2e-no-src"/,
      ],
      [
        "mutate-base-config",
        'const base = require(require.resolve("raw-stack/dependency-cruiser"));\nbase.forbidden.pop();\nmodule.exports = { extends: require.resolve("raw-stack/dependency-cruiser") };\n',
        /mutates the shared raw-stack dependency-cruiser config/,
      ],
      [
        "exclude-src",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { exclude: { path: ["^src/"] } } };\n',
        /options\.exclude hides src\/ or e2e\/ modules/,
      ],
      [
        "doNotFollow-src",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { doNotFollow: { path: ["^src/modules/"] } } };\n',
        /options\.doNotFollow hides src\/ or e2e\/ modules/,
      ],
      [
        "wrong-parser",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { parser: "tsc" } };\n',
        /options\.parser must remain "swc"/,
      ],
      [
        "load-error",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), broken: (() => { throw new Error("boom"); })() };\n',
        /\.dependency-cruiser\.cjs couldn't be loaded: boom/,
      ],
      [
        "extends-array-bypass",
        'module.exports = { extends: ["./relax.cjs", require.resolve("raw-stack/dependency-cruiser")] };\n',
        /must extend "raw-stack\/dependency-cruiser"/,
      ],
      [
        "options-includeOnly",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { includeOnly: "^src/main\\\\.ts$" } };\n',
        /options\.includeOnly narrows which modules dependency-cruiser checks/,
      ],
      [
        "options-focus",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { focus: "^src/main\\\\.ts$" } };\n',
        /options\.focus narrows which modules dependency-cruiser checks/,
      ],
      [
        "options-reaches",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { reaches: "^src/main\\\\.ts$" } };\n',
        /options\.reaches narrows which modules dependency-cruiser checks/,
      ],
      [
        "exclude-regexp",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { exclude: /^src\\// } };\n',
        /options\.exclude hides src\/ or e2e\/ modules/,
      ],
      [
        "exclude-regexp-path",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { exclude: { path: /^src\\// } } };\n',
        /options\.exclude hides src\/ or e2e\/ modules/,
      ],
      [
        "exclude-non-path-key",
        'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { exclude: { pathNot: "^dist/" } } };\n',
        /options\.exclude has an invalid pattern/,
      ],
    ];

    for (const [label, content, expected] of cases) {
      const project = createFakeProject();
      try {
        writeFiles(project.root, { ".dependency-cruiser.cjs": /** @type {string} */ (content) });
        const problems = guard(project.root, []);
        assert.ok(
          problems.some((p) => /** @type {RegExp} */ (expected).test(p)),
          `expected ${String(expected)} for ${String(label)}, got: ${JSON.stringify(problems)}`,
        );
      } finally {
        project.cleanup();
      }
    }
  });

  test("accepts valid .dependency-cruiser.cjs with custom clientBoundary rules and standard exclusions", () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        ".dependency-cruiser.cjs": `const { clientBoundary } = require("raw-stack/dependency-cruiser-rules");
module.exports = {
  extends: require.resolve("raw-stack/dependency-cruiser"),
  forbidden: [...clientBoundary({ serverModules: ["secrets"] })],
  options: {
    exclude: { path: ["^dist/", "^coverage/"] },
    doNotFollow: { path: ["node_modules"] },
    parser: "swc",
  },
};
`,
      });
      assert.deepEqual(guard(project.root, []), []);
    } finally {
      project.cleanup();
    }
  });

  test("rejects tsconfig.json with empty include, include omitting src, exclude hiding src/, or malformed JSON while accepting valid configs", () => {
    const badCases = [
      ["empty-include", JSON.stringify({ extends: "raw-stack/tsconfig.json", include: [] }), /"include" must cover "src"/],
      ["include-without-src", JSON.stringify({ extends: "raw-stack/tsconfig.json", include: ["e2e"] }), /"include" must cover "src"/],
      ["empty-files-without-include", JSON.stringify({ extends: "raw-stack/tsconfig.json", files: [] }), /"files" \(without "include"\) must cover all src\/ files/],
      ["narrow-files-without-include", JSON.stringify({ extends: "raw-stack/tsconfig.json", files: ["src/other.ts"] }), /"files" \(without "include"\) must cover all src\/ files/],
      ["exclude-src", JSON.stringify({ extends: "raw-stack/tsconfig.json", exclude: ["src"] }), /"exclude" hides src\//],
      ["exclude-src-glob", JSON.stringify({ extends: "raw-stack/tsconfig.json", exclude: ["src/**"] }), /"exclude" hides src\//],
      ["malformed-json", '{ "extends": "raw-stack/tsconfig.json", ', /tsconfig\.json is invalid JSON/],
    ];

    for (const [label, content, expected] of badCases) {
      const project = createFakeProject();
      try {
        writeFiles(project.root, { "tsconfig.json": /** @type {string} */ (content) });
        const problems = guard(project.root, []);
        assert.ok(
          problems.some((p) => /** @type {RegExp} */ (expected).test(p)),
          `expected ${String(expected)} for ${String(label)}, got: ${JSON.stringify(problems)}`,
        );
      } finally {
        project.cleanup();
      }
    }

    const good = createFakeProject();
    try {
      writeFiles(good.root, {
        "tsconfig.json": JSON.stringify({
          extends: "raw-stack/tsconfig.json",
          include: ["src", "e2e"],
          exclude: ["dist", "node_modules"],
        }),
      });
      assert.deepEqual(guard(good.root, []), []);
    } finally {
      good.cleanup();
    }
  });
});

describe("SWC AST retry, skip, fast-check, and double-cast guards", () => {
  test("catches multiline calls, computed property keys, test helpers/fixtures, and double type-casts in production files", () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        "src/multiline.test.ts": `import { fc, test } from "vite-plus/test";
test
  .skip("multiline skip", () => {});
test("multiline retry", {
  retry: 2,
}, () => {});
fc.assert(fc.property(fc.integer(), () => true), {
  numRuns: 5,
});
`,
        "src/computed.test.ts": `import { test } from "vite-plus/test";
test["skip"]("computed skip", () => {});
test["skip"]["each"]([1])("computed each skip", () => {});
test.skip.concurrent("multi-hop concurrent skip", () => {});
test.skip.concurrent.each([1])("multi-hop each skip", () => {});
const retry = 2;
test("computed retry", { ["retry"]: 3 }, ({ task }) => {
  task["retry"] = 2;
});
test("shorthand retry", { retry }, () => {});
`,
        "src/prop.property.test.ts": `import * as fc from "fast-check";
const numRuns = 1;
const seed = 42;
fc.assert(fc.property(fc.string(), () => true), { [\`numRuns\`]: 10 });
fc.assert(fc.property(fc.string(), () => true), { numRuns, seed });
`,
        "src/modules/app/fixtures.ts": `export const helperOpts = { ["retry"]: 1 };\nexport const test = (name: string) => name;\n`,
        "e2e/helpers.ts": `export const retryCfg = { retries: 2 };\nexport const skipIt = (t: any) => t.skip("x");\n`,
        "src/modules/app/helper.ts": `import { test } from "./fixtures.ts";\ntest.fixme("via fixture import", () => {});\n`,
        "src/modules/app/double-cast.ts": `export const bad1 = (x: string) => x as unknown as number;\nexport const bad2 = (x: string) => <number><unknown>x;\nexport const bad3 = (x: string) => (x as any) as number;\n`,
      });

      const problems = guard(project.root, [
        "src/multiline.test.ts",
        "src/computed.test.ts",
        "src/prop.property.test.ts",
        "src/modules/app/fixtures.ts",
        "e2e/helpers.ts",
        "src/modules/app/helper.ts",
        "src/modules/app/double-cast.ts",
      ]);

      assert.ok(problems.some((p) => p.includes("src/multiline.test.ts:2: test skip (.skip)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes('src/multiline.test.ts:5: test sets "retry"')), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/multiline.test.ts:8: fast-check settings (numRuns)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/computed.test.ts:2: test skip (.skip)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/computed.test.ts:3: test skip (.skip.each)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/computed.test.ts:4: test skip (.skip)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/computed.test.ts:5: test skip (.skip)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes('src/computed.test.ts:7: test sets "retry"')), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes('src/computed.test.ts:8: test sets "retry"')), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes('src/computed.test.ts:10: test sets "retry"')), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/prop.property.test.ts:4: fast-check settings (numRuns)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/prop.property.test.ts:5: fast-check settings (numRuns)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/prop.property.test.ts:5: fast-check settings (seed)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes('src/modules/app/fixtures.ts:1: test sets "retry"')), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes('e2e/helpers.ts:1: test sets "retries"')), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("e2e/helpers.ts:2: test skip (.skip)")), JSON.stringify(problems));
      assert.ok(problems.some((p) => p.includes("src/modules/app/helper.ts:2: test skip (.fixme)")), JSON.stringify(problems));
      assert.equal(
        problems.filter((p) => p.startsWith("src/modules/app/double-cast.ts:") && p.includes("double type-cast")).length,
        3,
        JSON.stringify(problems),
      );
    } finally {
      project.cleanup();
    }
  });

  test("does not false-positive on comments, string literals, single casts, test-file casts, or non-fast-check path/seed", () => {
    const project = createFakeProject();
    try {
      writeFiles(project.root, {
        "src/modules/app/index.ts": `// x as unknown as number; test.skip("a", () => {}); { retry: 2, numRuns: 1 }
/*
  configureGlobal({ numRuns: 1 })
  (a as any) as string
*/
export const docs = 'test.skip("a") retry: 2 numRuns: 1 as unknown as Foo';
export const seed = { seed: 1, path: "/api/health" };
export const singleCast = (x: string | number) => x as string;
`,
        "src/app.test.ts": `import { expect, test } from "vite-plus/test";
// test.skip("commented out", () => {})
test("allows double cast and string mentions in tests", () => {
  const val = ("x" as unknown) as number;
  const msg = "retry: 2 numRuns: 10 configureGlobal()";
  expect(typeof val).toBe("number");
  expect(msg.length).toBeGreaterThan(0);
});
`,
        "e2e/cookie.spec.ts": `import { expect, test } from "@playwright/test";
test("cookie path does not trigger fast-check guard", async ({ context }) => {
  await context.addCookies([{ name: "a", value: "b", domain: "localhost", path: "/" }]);
  expect(true).toBe(true);
});
`,
      });

      const problems = guard(project.root, [
        "src/modules/app/index.ts",
        "src/app.test.ts",
        "e2e/cookie.spec.ts",
      ]);
      assert.deepEqual(problems, []);
    } finally {
      project.cleanup();
    }
  });
});

describe("scratch-copy raw-stack verify failure proofs for ticket #37 guardrails", () => {
  test("raw-stack verify fails on non-.ts vite config, weakened lint rule, depcruise hiding src, tsconfig excluding src, double cast, stray prod file, and e2e importing src", () => {
    const violations = [
      [
        "non-ts-vite-config",
        { "vite.config.js": "export default {};\n" },
        /FAIL {2}guard/,
        /vite\.config\.js: name the Vite config vite\.config\.ts/,
      ],
      [
        "weakened-lint-rule",
        {
          "vite.config.ts":
            'import { rawStack } from "raw-stack/vite";\nconst base = rawStack();\nexport default { ...base, lint: { ...base.lint, rules: { ...base.lint.rules, "typescript/no-explicit-any": "warn" } } };\n',
        },
        /FAIL {2}guard/,
        /weakens or removes shared lint rule "typescript\/no-explicit-any"/,
      ],
      [
        "depcruise-exclude-src",
        {
          ".dependency-cruiser.cjs":
            'module.exports = { extends: require.resolve("raw-stack/dependency-cruiser"), options: { exclude: { path: ["^src/"] } } };\n',
        },
        /FAIL {2}guard/,
        /options\.exclude hides src\/ or e2e\/ modules/,
      ],
      [
        "tsconfig-exclude-src",
        { "tsconfig.json": JSON.stringify({ extends: "raw-stack/tsconfig.json", exclude: ["src/**"] }) },
        /FAIL {2}guard/,
        /tsconfig\.json "exclude" hides src\//,
      ],
      [
        "double-cast-in-prod",
        {
          "src/main.ts": 'import { castIt } from "./modules/app/index.ts";\nconsole.log(castIt("a"));\n',
          "src/modules/app/index.ts": "export const castIt = (x: string) => x as unknown as number;\n",
        },
        /FAIL {2}guard/,
        /double type-cast bypasses the type checker/,
      ],
      [
        "stray-prod-file",
        {
          "src/main.ts": 'import { helper } from "./helpers.ts";\nconsole.log(helper());\n',
          "src/helpers.ts": "export const helper = () => 1;\n",
        },
        /FAIL {2}health/,
        /\[stray-prod-file\] src\/helpers\.ts/,
      ],
      [
        "e2e-imports-src",
        {
          "src/main.ts": 'import { greet } from "./modules/greeting/index.ts";\nconsole.log(greet());\n',
          "src/modules/greeting/index.ts": 'export const greet = () => "hi";\n',
          "e2e/leak.test.ts": 'import { greet } from "../src/modules/greeting/index.ts";\nconsole.log(greet());\n',
        },
        /FAIL {2}dependency-cruiser/,
        /e2e-no-src: e2e\/leak\.test\.ts -> src\/modules\/greeting\/index\.ts/,
      ],
    ];

    for (const [label, files, failLine, detailLine] of violations) {
      const project = createFakeProject();
      try {
        writeFiles(project.root, /** @type {Record<string, string>} */ (files));
        const res = runCli(project.root, ["verify"]);
        assert.equal(res.status, 1, `expected verify failure for ${String(label)}, got stdout:\n${res.stdout}`);
        assert.match(res.stdout, /** @type {RegExp} */ (failLine), `unexpected stdout for ${String(label)}:\n${res.stdout}`);
        assert.match(res.stdout, /** @type {RegExp} */ (detailLine), `unexpected stdout for ${String(label)}:\n${res.stdout}`);
      } finally {
        project.cleanup();
      }
    }
  });
});
