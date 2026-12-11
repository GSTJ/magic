/**
 * Test harness: run a real linter over a temp directory with the real plugin
 * loaded, and read the diagnostics back.
 *
 * Asserting against a linter's actual output rather than a hand-rolled
 * RuleTester is the whole point: these rules exist to run under the
 * `createOnce` plugin API, and a mock context would happily pass while the
 * real integration broke.
 *
 * `lint` drives `bun lint`, which reads `.oxlintrc.json`, loads `jsPlugins`
 * and emits oxlint's JSON shape. It starts in ~15ms against oxlint's ~80ms,
 * and every call is async with its own temp directory, so a whole file of
 * tests can run concurrently. `lintWithOxlint` runs the same fixture through
 * the oxlint binary the package is named for; `compat.test.mjs` uses it once.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require_ = createRequire(import.meta.url);

const packageRoot = join(import.meta.dirname, "..");

const bunLintCommand = [
  process.execPath,
  "lint",
  "--no-script",
  "--format",
  "json",
  ".",
];

const oxlintCommand = () => [
  join(
    dirname(require_.resolve("oxlint/package.json", { paths: [packageRoot] })),
    "bin",
    "oxlint",
  ),
  "--format",
  "json",
  ".",
];

/**
 * How many child processes this file keeps alive at once. Tests are
 * concurrent, so without a cap all twenty in-flight tests spawn together, and
 * under `bun test --parallel` every worker does that at the same moment.
 * Measured on a 10-core machine: past roughly 48 live children the spawns
 * stall long enough to hit the 5s test timeout, while 6 per file costs nothing
 * against 20 when the file runs alone.
 */
const MAX_LIVE_CHILDREN = 6;
let liveChildren = 0;
const waitingForSlot = [];

/** Run `task` once one of the child-process slots is free. */
const withChildSlot = async (task) => {
  if (liveChildren < MAX_LIVE_CHILDREN) {
    liveChildren += 1;
  } else {
    // The finishing task hands its slot straight over, so the count stays put.
    await new Promise((resolve) => {
      waitingForSlot.push(resolve);
    });
  }
  try {
    return await task();
  } finally {
    const next = waitingForSlot.shift();
    if (next) {
      next();
    } else {
      liveChildren -= 1;
    }
  }
};

/** Spawn `command` in `cwd` and collect what it printed. Never throws on exit code. */
const spawnAndCollect = (command, cwd) =>
  withChildSlot(async () => {
    const child = Bun.spawn(command, {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  });

/**
 * @typedef {{
 *   files: Record<string, string>,
 *   rules: Record<string, unknown>,
 *   overrides?: unknown[],
 * }} LintOptions
 * @typedef {{ ruleId: string, message: string, file: string, line: number }} Diagnostic
 */

/**
 * @param {string[]} command
 * @param {LintOptions} options
 * @returns {Promise<Diagnostic[]>}
 */
const lintWithCommand = async (command, { files, rules, overrides }) => {
  const dir = await mkdtemp(join(tmpdir(), "magic-oxlint-plugin-"));

  try {
    const writes = [
      writeFile(
        join(dir, ".oxlintrc.json"),
        JSON.stringify({
          // An absolute specifier keeps resolution independent of where the
          // temp directory lands relative to node_modules.
          jsPlugins: [
            { name: "magic", specifier: join(packageRoot, "dist", "index.js") },
          ],
          rules,
          ...(overrides ? { overrides } : {}),
        }),
      ),
    ];

    for (const [name, contents] of Object.entries(files)) {
      const target = join(dir, name);
      writes.push(
        mkdir(dirname(target), { recursive: true }).then(() =>
          writeFile(target, contents),
        ),
      );
    }
    await Promise.all(writes);

    const { stdout, stderr, exitCode } = await spawnAndCollect(command, dir);

    // Both linters exit non-zero whenever they report anything, which is the
    // normal case here. The JSON payload is still on stdout; no payload at all
    // means the run itself failed (bad config, plugin that would not load).
    if (!stdout) {
      throw new Error(
        `${command[0]} exited ${exitCode} without a JSON report:\n${stderr}`,
      );
    }

    const parsed = JSON.parse(stdout);
    const diagnostics = Array.isArray(parsed)
      ? parsed
      : (parsed.diagnostics ?? []);

    return diagnostics.map((diagnostic) => ({
      ruleId: diagnostic.code ?? diagnostic.ruleId ?? "",
      message: diagnostic.message ?? "",
      file: diagnostic.filename ?? diagnostic.fileName ?? "",
      line: diagnostic.labels?.[0]?.span?.line ?? 0,
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Lint with `bun lint`.
 *
 * @param {LintOptions} options
 * @returns {Promise<Diagnostic[]>}
 */
export const lint = (options) => lintWithCommand(bunLintCommand, options);

/**
 * Lint with the real oxlint binary from node_modules. ~5x slower to start, so
 * keep it to the compatibility test.
 *
 * @param {LintOptions} options
 * @returns {Promise<Diagnostic[]>}
 */
export const lintWithOxlint = (options) =>
  lintWithCommand(oxlintCommand(), options);

/** Count diagnostics whose rule id contains `name`. */
export const countFor = (diagnostics, name) =>
  diagnostics.filter((diagnostic) => diagnostic.ruleId.includes(name)).length;
