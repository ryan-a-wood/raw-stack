# Features

What `raw-stack` provides for TypeScript projects on Vite+, and which tests verify each capability. Each section below summarizes how a capability works—its CLI commands, flags, environment variables, presets, hooks, or template skills—and maps it to the tests that cover it.

## Tiered Verification CLI & Hooks

Runs a fast edit-time and stop-time verification loop locally, and a deterministic full verification suite before PRs and in CI.

- `raw-stack verify`: fast tier—runs `vp check --fix`, `vp test related --run --project unit --passWithNoTests` for changed `src/` source files, `dependency-cruiser` on `src/` (and `e2e/` when present), `raw-stack` guard, and strict module health checks.
- `raw-stack verify --checks`: full non-browser tier—runs `vp check` (no fixes), `vp test run --project unit --update=none` with `RAW_STACK_PROPERTY_RUNS=1000`, `vp test run --project e2e --update=none`, `dependency-cruiser` on `src/` (and `e2e/` when present), guard over all project files, and strict module health checks in parallel.
- `raw-stack verify --browser`: runs Playwright browser tests (`playwright test`) when `playwright.config.ts` exists, or skips cleanly when it does not.
- `raw-stack verify --full`: runs `--checks` first and `playwright test` strictly afterward (when `playwright.config.ts` exists) so browser tests do not compete for CPU and RAM.
- `RAW_STACK_PR_BROWSER_TESTS="off"` skips browser tests on CI `pull_request` runs (`GITHUB_EVENT_NAME=pull_request`), and `RAW_STACK_MAIN_BROWSER_TESTS="off"` skips them on CI `push` runs (`GITHUB_EVENT_NAME=push`); local runs always execute them. All `verify` modes clear `SMOKE_BASE_URL` and `SMOKE_HEADERS_JSON` so unit, e2e, and browser checks stay offline.
- `hooks/after-edit.js` (Claude Code `PostToolUse` on `Edit|Write|MultiEdit`): runs `guard` on the edited file, checks `vite.config.ts` with `testConfigProblems`, and runs `vp lint --format agent <file>` on source files, exiting `2` on failure.
- `hooks/before-stop.js` (Claude Code `Stop`): fingerprints the working tree, skips when unchanged since the last pass, runs the fast `raw-stack verify` tier, exits `2` on failure, and allows stopping if nothing changed after a previous failure so sessions cannot loop indefinitely.

Covered by `test/verify.test.js` and `scripts/try-template.sh`.

## Guardrails & Anti-Tampering

Blocks suppression comments, test retries and skips, weakened property tests, misplaced snapshots, and relaxed project or CI configurations.

- `raw-stack guard [files...]`: scans the given files (or all non-ignored tracked/untracked project files) and validates project configuration files (`tsconfig.json`, `vite.config.ts`, `.dependency-cruiser.cjs`, `playwright.config.ts`, `package.json`, `.github/workflows/verify.yml`).
- Suppression comments & unsafe double casts rejected in source files: `oxlint-disable`, `oxfmt-ignore`, `eslint-disable`, `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, and `dependency-cruiser-ignore` in source files, plus double type-casts (`as unknown as T`) in production source files (checked via `@swc/core` AST without false positives in comments or strings).
- Zero test retries: uses `@swc/core` AST inspection to reject `retry` / `retries` / `task.retry = ...` (including multiline calls and computed property keys like `["retry"]`) in files importing `vite-plus/test`, `vitest`, or `@playwright/test` as well as test helpers/fixtures under `src/` and `e2e/` (ignoring comments and strings); also rejects `retry` and tagged `retry` in `vite.config.ts`, `vitest.config.*` / `vitest.workspace.*` files, and `--retry` / `--retries` flags in `package.json` scripts and `.github/workflows/*.yml`.
- Zero test skips: uses `@swc/core` AST inspection across files importing `vite-plus/test`, `vitest`, or `@playwright/test` and test helpers/fixtures under `src/` and `e2e/` to reject `.skip`, `.fixme`, `.todo`, `.skipIf`, `.runIf` (including `.each`/`.for`), `xit`, `xtest`, and `xdescribe`.
- Fast-check weakening checks: uses `@swc/core` AST inspection in files referencing `fast-check` (and test helpers/fixtures) to reject `numRuns`, `seed`, `path`, `interruptAfterTimeLimit`, `skipAllAfterTimeLimit`, `maxSkipsPerRun`, and `configureGlobal` (including multiline calls and computed property keys like `["numRuns"]`).
- Snapshot location and file restrictions: rejects separate-file snapshot matchers (`toMatchSnapshot`, `toMatchFileSnapshot`, `toThrowErrorMatchingSnapshot`) and rejects inline snapshots (`toMatchInlineSnapshot`, `toThrowErrorMatchingInlineSnapshot`) outside `e2e/`.
- `vite.config.ts` checks: rejects non-`.ts` root Vite config files (`vite.config.js`, `vite.config.mjs`, `vite.config.cjs`, `vite.config.mts`, `vite.config.cts`), requires `...rawStack()` via AST inspection, loads `vite.config.ts` to verify resolved `lint` (required `plugins`, `categories`, `options.typeAware === true`, `options.typeCheck === true`, every shared non-`"off"` rule in `rules` and `overrides` preserved without weakening, and `lint.ignorePatterns` not hiding `src/` or `e2e/`, while allowing extra plugins/rules/overrides), `fmt` (present and `fmt.ignorePatterns` not hiding `src/` or `e2e/`), `staged` (`"*"` includes `vp check --fix`/`vp check` and `raw-stack guard`), `test.projects`, and `test.passWithNoTests` match `rawStack()`, and rejects `include`, `exclude`, `dir`, `root`, `allowOnly`, `testNamePattern`, `project`, `RAW_STACK_*` test env vars, `UPDATE_SNAPSHOT`, and `update`.
- `.github/workflows/verify.yml` checks: requires `pull_request` and `push` triggers, `raw-stack snapshots`, and either `pnpm verify` / `pnpm run verify` (requiring `package.json`'s `"verify"` script to equal `"raw-stack verify --full"`), `pnpm exec raw-stack verify --full`, or split `raw-stack verify --checks` (or `pnpm verify:checks`) plus `raw-stack verify --browser` (or `pnpm verify:browser`) when `playwright.config.ts` exists; rejects `continue-on-error`, `if: false` in jobs or steps, setting both `RAW_STACK_PR_BROWSER_TESTS: "off"` and `RAW_STACK_MAIN_BROWSER_TESTS: "off"` simultaneously (at least one CI trigger must run browser tests), `paths`, `paths-ignore`, `branches-ignore`, and `--retry` / `--retries`.
- `tsconfig.json` and `.dependency-cruiser.cjs` checks: rejects `tsconfig.json` overrides of shared `compilerOptions`, empty `include` or `include` omitting `src/`, `exclude` patterns hiding `src/`, and malformed JSON cleanly as guard problems; loads `.dependency-cruiser.cjs` and rejects mutating the shared config, redefining any `SHARED_RULES` entry, changing `options.parser` away from `"swc"`, or adding `options.exclude` / `options.doNotFollow` patterns that hide `src/` or `e2e/` modules beyond `dist`, `coverage`, and `node_modules`.

Covered by `test/workflows.test.js`, `test/dependency-cruiser.test.js`, `test/playwright.test.js`, `test/smoke.test.js`, `test/verify.test.js`, and `scripts/try-template.sh`.

## Module Health Enforcement

Computes per-unit module health metrics with `@swc/core` and fails verification on oversized modules, wide interfaces, high sibling coupling, or dead exports.

- `raw-stack health [--json] [--strict]`: inspects each top-level module (`src/modules/<mod>/`) and 1-level submodule (`src/modules/<mod>/<submod>/`) independently, printing a summary table (or JSON with `--json`); exits `0` by default for inspection or `1` on violations with `--strict`. `raw-stack verify` always fails on violations.
- Per-unit production file cap (`prod-files`): `<= 20` production `.ts`/`.tsx` files per unit (excluding `*.test.ts(x)`, `*.d.ts`, `src/testing/`, `e2e/`, and `smoke/`).
- Entrypoint export cap (`index-exports`): `<= 25` exports per entrypoint, checking `index.ts(x)` and `client.ts(x)` independently.
- Top-level sibling fan-out (`sibling-fan-out`): `<= 50%` of sibling modules under `src/modules/` once at least `6` sibling modules exist (7+ top-level modules), evaluated across all production files in `src/modules/<mod>/**`.
- Unused and test-only export checks (`unused-exports`): exported values in `index.ts(x)` or `client.ts(x)` must have at least one external production importer (`unused` and `testOnly` value exports fail); exported types and interfaces transitively referenced by a live exported signature in the same entrypoint (`usedBySignature`) pass, while unreferenced dead type exports fail.
- Non-entrypoint production files outside `src/modules/`: flags stray production `.ts`/`.tsx` files outside `src/modules/` (allowing `src/main.ts(x)`, `src/browser.ts(x)`, `src/modules/**`, `src/testing/**`, `*.test.ts(x)`, and `*.d.ts`).

Covered by `test/health.test.js`, `test/verify.test.js`, `test/smoke.test.js`, and `scripts/try-template.sh`.

## Deep Modules & Client/Server Import Boundaries

Enforces encapsulated module and 1-level submodule entrypoints, browser/server isolation, white-box property test access, and dependency-graph hygiene via dependency-cruiser.

- `raw-stack/dependency-cruiser` (`config/dependency-cruiser.cjs`): shared dependency-cruiser ruleset using the `swc` parser; `raw-stack verify` cruises `src/` (and `e2e/` when present) and fails if 0 files in `src/` are cruised.
- Deep module encapsulation (`deep-modules`, `deep-modules-from-outside`): callers outside a module may import it only through `src/modules/<mod>/index.ts(x)` or optional `src/modules/<mod>/client.ts(x)`.
- Automatic 1-level submodule encapsulation (`submodule-encapsulation`, `submodule-encapsulation-from-parent`) and max nesting depth 1 (`module-max-depth`, `module-max-depth-from`, `module-max-depth-orphan`): parent files and sibling submodules may import `src/modules/<mod>/<submod>/` only through its `index.ts(x)` or `client.ts(x)`, external modules cannot import submodules at all, and nesting deeper than `src/modules/<mod>/<submod>/<file>` is forbidden.
- Zero-config client/server isolation (`client-no-node`, `client-no-server`, plus transitive runtime reachability check in `lib/verify.js`): browser entrypoints and client files (`src/browser.ts(x)`, `src/modules/<mod>/client.ts(x)`, `src/modules/<mod>/<submod>/client.ts(x)`, `*.client.ts(x)`, `/client/`, excluding tests) cannot reach runtime Node built-ins (`type-only` imports allowed), `*.server.ts(x)`, `/server/`, or `src/modules/database/`.
- Custom boundary builders in `raw-stack/dependency-cruiser-rules` (`config/dependency-cruiser-rules.cjs`): `clientBoundary({ serverModules, clientPattern?, name? })` blocks client files from reaching extra server modules, Node built-ins (`node:<name>` or `node:*`), or regex path patterns; `deepSubmodules({ modules?, name? })` provides backwards-compatible submodule rules. Both reject names colliding with `SHARED_RULE_NAMES`.
- E2e isolation & graph hygiene: `e2e-no-src` forbids `e2e/` files from importing `src/`; `*.property.test.ts(x)` (and unit tests inside a module) may import internal module files directly without widening `index.ts`; also enforces `no-circular`, `no-orphans` (reachability from `src/main.ts(x)` / `src/browser.ts(x)`), `not-to-unresolvable`, `no-undeclared-deps`, `not-to-dev-dep`, `not-to-test`, and `not-to-testing` (`src/testing/`).

Covered by `test/dependency-cruiser.test.js`, `test/verify.test.js`, `test/smoke.test.js`, and `scripts/try-template.sh`.

## Strict TypeScript, Vite+, Oxlint, Oxfmt & Property Testing Presets

Provides strict TypeScript 7 compiler settings, type-aware Oxlint rules, Oxfmt formatting, Vitest project configuration, and fast-check run-count setup.

- `raw-stack/tsconfig.json` (`config/tsconfig.json`): enforces `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters`, `allowUnreachableCode: false`, `allowUnusedLabels: false`, `noUncheckedSideEffectImports`, `forceConsistentCasingInFileNames`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `isolatedModules`, `allowImportingTsExtensions`, `rewriteRelativeImportExtensions`, `noEmit`, and `skipLibCheck`.
- `raw-stack/vite` (`config/vite.js` `rawStack()`): configures type-aware Oxlint (`plugins: ["typescript", "unicorn", "oxc", "import"]`, `correctness`/`suspicious` at error, bans `any`, non-null `!`, unsafe calls/assignments/returns, floating/misused promises, and enforces `switch-exhaustiveness-check`, `consistent-type-imports`, `max-lines-per-function: 60` except test files, `max-lines: 300`, `max-params: 4`, `max-depth: 4`), Oxfmt (`fmt: {}`), `staged` pre-commit checks (`vp check --fix`, `raw-stack guard`), and Vitest projects `unit` (`src/**/*.test.ts(x)`) and `e2e` (`e2e/**/*.test.ts`, 30 s timeout), plus `smoke` (`smoke/**/*.smoke.test.ts`) when `SMOKE_BASE_URL` is set.
- `config/property-setup.js`: loaded via `unit` project `setupFiles`; dynamically imports optional peer `fast-check` and calls `configureGlobal({ numRuns })` with `100` by default or `RAW_STACK_PROPERTY_RUNS` (`1000` in `--checks` / `--full`).

Covered by `test/verify.test.js`, `test/smoke.test.js`, and `scripts/try-template.sh`.

## Browser Testing Harness

Configures parallel, zero-retry Playwright browser tests across Chromium locally and Chromium/WebKit in CI with native sharding and anti-flakiness checks.

- `raw-stack/playwright` (`config/playwright.js` `rawStackPlaywright(options?)`): sets `testDir: "e2e"`, `testMatch: "**/*.spec.ts"`, `fullyParallel: true`, `retries: 0`, `forbidOnly: ci`, `use.trace: "retain-on-failure"`, optional `baseURL` / `webServer` / `use`, Chromium locally, and Chromium + WebKit in CI (`CI` env var or `ci` option).
- `PW_SHARD` (`"<current>/<total>"`, e.g., `"2/4"`, parsed by `parsePlaywrightShard()`): configures Playwright `shard` when `total > 1`, omits it when unset/empty/`"1/1"`, and throws on malformed or out-of-range shard strings.
- CI matrix & split workflow support: `template/.github/workflows/verify.yml` resolves `mcr.microsoft.com/playwright:v<version>-noble` from `pnpm-lock.yaml` and documents a split `--checks` + sharded `--browser` job layout.
- Playwright guardrails (`lib/browser-tests.js`): uses `@swc/core` AST inspection across `e2e/` (including helper and fixture files) and `smoke/` to reject `.waitForTimeout(`, `.waitForSelector(`, and CSS/XPath selectors (`.locator("...")`, `.$`, `.$$`, `.$eval`, `.$$eval`, `xpath=`, `css=`), including multiline calls and computed member access (e.g., `page["locator"](".foo")`), without false-positives in comments or strings; rejects non-`.ts` `playwright.config.*` files, missing `...rawStackPlaywright(`, `{ ci: false }`, emptied `projects: []`, and overrides of shared keys (`fullyParallel`, `forbidOnly`, `testDir`, `testMatch`, `testIgnore`, `grep`, `grepInvert`, `trace`).

Covered by `test/playwright.test.js`, `test/verify.test.js`, `test/workflows.test.js`, and `test/smoke.test.js`.

## Inline Snapshot Review & Reporting

Diffs inline expect snapshots against the branch base commit so PR job summaries show every added, changed, or removed snapshot with its prior value.

- `raw-stack snapshots [--base <ref>]`: finds the merge-base against `<ref>` (defaulting to `origin/HEAD`, `origin/main`, `main`, or `master`), scans source files in the working tree vs. that commit for filled `toMatchInlineSnapshot` and `toThrowErrorMatchingInlineSnapshot` values (dedented to ignore indentation shifts), and prints added and changed/removed snapshots with their old values.
- Never fails the build (exits `0` unless `--base` cannot be resolved) and appends a `## Snapshots` Markdown block to `GITHUB_STEP_SUMMARY` in GitHub Actions.
- Works alongside `guard` (inline snapshots allowed only under `e2e/`) and `--update=none` in `--checks` / `--full` so CI never auto-writes snapshots.

Covered by `test/workflows.test.js` (CI enforcement of `raw-stack snapshots`) and `scripts/try-template.sh` (runs `verify --full` with `--update=none` and `e2e/greeting.test.ts` inline snapshot).

## Post-Deploy Smoke Verification

Waits for a deployed revision to serve the expected git SHA and runs non-retried Vitest and optional Playwright smoke tests against a live URL without leaking header secrets.

- `raw-stack smoke --url <base-url> [--sha <git-sha>] [--health-path /api/health] [--health-timeout-ms 30000] [--browser]`: validates `<base-url>` (`http:`/`https:`, no query string or hash, trailing slashes stripped), optionally polls `<base-url><health-path>` (every `2000` ms by default, or `RAW_STACK_SMOKE_POLL_INTERVAL_MS`), and runs `smoke/**/*.smoke.test.ts` via `vp test run --project smoke --update=none`, plus `smoke/**/*.smoke.spec.ts` via `playwright test` when `--browser` is passed.
- `/api/health` readiness contract: requires HTTP `200` and a case-insensitive exact or 4+ char prefix match in `X-Build-Sha` and/or JSON `{ "ok": true, "sha": "<git-sha>" }` (`ok: false` is treated as not ready).
- `SMOKE_BASE_URL` and `SMOKE_HEADERS_JSON`: validates `SMOKE_HEADERS_JSON` as a JSON object mapping valid HTTP header names to string values without CR/LF, scrubs secret values (`[REDACTED]`) from subprocess output, and forwards both to Vitest and Playwright (`rawStackPlaywright()` switches `testDir` to `"smoke"`, `testMatch` to `"**/*.smoke.spec.ts"`, `baseURL` to `SMOKE_BASE_URL`, merges `SMOKE_HEADERS_JSON` into `extraHTTPHeaders`, and sets `webServer: undefined`).
- Offline verify isolation: `smoke/` is omitted from `rawStack().test.projects` and `raw-stack verify` whenever `SMOKE_BASE_URL` is unset, and `no-orphans` / `raw-stack health` do not penalize `smoke/` files while `raw-stack guard` still enforces suppressions, zero retries, and Playwright rules there.

Covered by `test/smoke.test.js` and `test/playwright.test.js`.

## Cloudflare Secrets Provisioning

Inspects a project's Wrangler configuration, creates a least-privilege Cloudflare API token, and stores `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in GitHub Actions secrets.

- `raw-stack cloudflare-secrets [--repo owner/name] [--account-id id] [--config file] [--dry-run]`: reads `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml` (top level and every `env.*`).
- Least-privilege token scoping: grants `Workers Scripts Write` and `Account Settings Read` for any Worker, plus `D1 Write` (`d1_databases`), `Workers KV Storage Write` (`kv_namespaces`), `Workers R2 Storage Write` (`r2_buckets`), `Queues Write` (`queues`), and zone-scoped `Workers Routes Write` (`routes` / `route`, including custom domains); fails before creating anything if unsupported Wrangler keys appear.
- Bootstrap token & account lookup: resolves the bootstrap token from `$RAW_STACK_CLOUDFLARE_BOOTSTRAP_TOKEN`, then macOS keychain service `raw-stack-cloudflare-bootstrap`, then mode-600 `~/.config/raw-stack/cloudflare-bootstrap-token` (or `$XDG_CONFIG_HOME`); resolves the account from `--account-id`, Wrangler `account_id`, `$CLOUDFLARE_ACCOUNT_ID`, or the bootstrap token's single account.
- Safe rotation & secret hygiene: checks `gh` auth/repo access and resolves permissions/zones upfront, passes secret values to `gh secret set` via stdin only, revokes a newly created token if storing secrets fails, and revokes older `github-actions <owner>/<repo>` tokens after updating secrets.

Covered by `test/cloudflare-secrets.test.js`.

## Starter Template & Agent Skills

Provides a starter TypeScript project template wired with Claude Code hooks, locked config permissions, agent skills, and example module, property, and e2e tests.

- `template/`: starter project containing `tsconfig.json`, `vite.config.ts`, `.dependency-cruiser.cjs`, `.vite-hooks/pre-commit` (`vp staged`), `.github/workflows/verify.yml`, `AGENTS.md`, `CLAUDE.md`, `package.json` (`verify: "raw-stack verify --full"`), and an initial `greeting` module (`src/modules/greeting/index.ts`, `format.ts`, `greeting.test.ts`, `greeting.property.test.ts`).
- `template/.claude/settings.json`: configures `PostToolUse` (`hooks/after-edit.js`) and `Stop` (`hooks/before-stop.js`, 300 s timeout) hooks and denies agent `Edit`/`Write` access to `tsconfig.json`, `.dependency-cruiser.cjs`, `.claude/settings.json`, and `pnpm-workspace.yaml`.
- `template/.claude/skills/verify/SKILL.md`: guides agents to run `pnpm verify`, exercise the app against `FEATURES.md`, add `e2e/` and property tests, and enforce zero retries.
- `template/.claude/skills/audit/SKILL.md`: defines a read-only whole-repo architecture audit using `raw-stack health --json`, unit-test-to-prod-LOC ratios, `git log --stat` footprints, 300-line/split smells, `FEATURES.md`/`e2e/` alignment, and a deep-module rubric to produce refactor issue specs.
- `template/FEATURES.md` & `template/e2e/greeting.test.ts`: demonstrates the cross-repo `## <Feature Name>` specification format and CLI e2e/inline-snapshot testing.

Covered by `scripts/try-template.sh`, `test/audit-skill.test.js`, `test/workflows.test.js`, and `template/e2e/greeting.test.ts`.
