import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const require_ = createRequire(import.meta.url);

const packageRoot = join(import.meta.dirname, "..");

const VARIANTS = ["base", "react", "react-native", "next", "expo"];

/**
 * The linter this repo runs. `bun lint` reads oxlint configs natively, takes
 * the same `-c` / `--format json` flags and emits the same JSON report, and
 * it starts several times faster, so every behavioural test below goes
 * through it.
 */
const bunLint = [process.execPath, "lint", "--no-script"];

/**
 * The linter these configs are published for. Only the compatibility test at
 * the bottom of this file spawns it.
 */
const oxlint = () => [
  join(
    dirname(require_.resolve("oxlint/package.json", { paths: [packageRoot] })),
    "bin",
    "oxlint",
  ),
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
 * Lint a set of files with a variant's shipped JSON and return the JSON
 * report. Both linters validate the whole config before they lint, and an
 * unknown rule or plugin name is a hard error with no JSON on stdout, so a
 * report coming back at all means the config is structurally valid, not
 * merely parseable.
 *
 * @param {string[]} linter
 * @param {string} configPath
 * @param {Record<string, string>} files file name inside `src/` to source
 */
const lintFilesUsing = async (linter, configPath, files) => {
  const dir = await mkdtemp(join(tmpdir(), "magic-oxlint-config-"));
  try {
    await mkdir(join(dir, "src"));
    await Promise.all(
      Object.entries(files).map(([fileName, source]) =>
        writeFile(join(dir, "src", fileName), source),
      ),
    );

    const { stdout, stderr, exitCode } = await spawnAndCollect(
      [...linter, "-c", configPath, "--format", "json", "src"],
      dir,
    );

    // A non-zero exit is normal whenever anything is reported; the report is
    // still on stdout. No stdout means the run itself failed.
    if (!stdout) {
      throw new Error(
        `${linter.join(" ")} exited ${exitCode} without a JSON report:\n${stderr}`,
      );
    }
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Lint one file with `bun lint`. */
const lintWith = (configPath, source, fileName = "a.tsx") =>
  lintFilesUsing(bunLint, configPath, { [fileName]: source });

describe.concurrent("shipped JSON variants", () => {
  for (const variant of VARIANTS) {
    it(`${variant}.json is accepted by the linter`, async () => {
      const result = await lintWith(
        join(packageRoot, `${variant}.json`),
        "export const value = 1;\n",
      );

      // A config error surfaces as a non-JSON parse failure or an empty run;
      // reaching here with a diagnostics array means the linter validated it.
      expect(Array.isArray(result.diagnostics)).toBe(true);
      expect(result.diagnostics.length).toBe(0);
    });
  }

  it("keeps the JSON mirrors in sync with the JS entry points", async () => {
    const loaded = await Promise.all(
      VARIANTS.map(async (variant) => ({
        variant,
        json: JSON.parse(
          readFileSync(join(packageRoot, `${variant}.json`), "utf8"),
        ),
        module: await import(join(packageRoot, "dist", `${variant}.js`)),
      })),
    );

    for (const { variant, json, module } of loaded) {
      // The JS form resolves jsPlugin specifiers to absolute paths, so compare
      // everything except that field.
      const { $schema, jsPlugins: _jsonPlugins, ...jsonRest } = json;
      const { jsPlugins: _jsPlugins, ...jsRest } = module.default;

      expect($schema, `${variant}.json is missing $schema`).toBeTruthy();
      expect(
        jsonRest,
        `${variant}.json has drifted from dist/${variant}.js — rebuild the package`,
      ).toStrictEqual(jsRest);
    }
  });
});

describe.concurrent("variant composition", () => {
  it("react inherits base rules", async () => {
    const base = await import(join(packageRoot, "dist", "base.js"));
    const react = await import(join(packageRoot, "dist", "react.js"));

    expect(react.default.rules["no-console"]).toBe(
      base.default.rules["no-console"],
    );
    expect(react.default.rules["react/jsx-key"]).toBeTruthy();
    expect(react.default.plugins.includes("typescript")).toBe(true);
    expect(react.default.plugins.includes("react")).toBe(true);
  });

  it("expo inherits the react-native ignore patterns", async () => {
    const expo = await import(join(packageRoot, "dist", "expo.js"));

    expect(expo.default.ignorePatterns.includes("**/ios/**")).toBe(true);
    expect(expo.default.ignorePatterns.includes("**/.expo/**")).toBe(true);
  });

  it("allows separate declarations while keeping safety rules enabled", async () => {
    const result = await lintWith(
      join(packageRoot, "base.json"),
      [
        "const first = process.env.FIRST;",
        "const second = process.env.SECOND;",
        "export const values = [first, second];",
        "",
      ].join("\n"),
    );

    expect(
      result.diagnostics.some(
        (diagnostic) => diagnostic.code === "eslint(one-var)",
      ),
    ).toBe(false);
    expect(
      result.diagnostics.some(
        (diagnostic) => diagnostic.code === "eslint(no-restricted-properties)",
      ),
      "expected no-restricted-properties to fire on process.env",
    ).toBe(true);
  });

  it("base bans namespace imports, react allows the ecosystem ones", async () => {
    const source = [
      'import * as React from "react";',
      'import * as Dialog from "@radix-ui/react-dialog";',
      'import * as utils from "./utils";',
      "",
      "export const value = [React, Dialog, utils];",
    ].join("\n");

    const codes = async (variant) => {
      const result = await lintWith(
        join(packageRoot, `${variant}.json`),
        `${source}\n`,
      );
      return result.diagnostics
        .filter((d) => d.code === "import(no-namespace)")
        .map((d) => d.labels[0].span.line);
    };

    const [base, react] = await Promise.all([codes("base"), codes("react")]);

    expect(base, "base should report every namespace import").toStrictEqual([
      1, 2, 3,
    ]);
    expect(
      react,
      "react should ignore `react` and `@radix-ui/*` only",
    ).toStrictEqual([3]);
  });

  it("applies the jest recommended set in test files, identically in every variant", async () => {
    // Each line trips a `flat/recommended` rule that is *not* one of the rules
    // the preset used to name explicitly. They were all silently off in `base`.
    const source = [
      "expect(1).toBe(1);",
      "",
      "describe('suite', async () => {",
      "  it('conditional', () => {",
      "    try {",
      "      expect(1).toBe(2);",
      "    } catch {",
      "      expect(true).toBe(true);",
      "    }",
      "  });",
      "  it('callback', (done) => {",
      "    done();",
      "  });",
      "  it('alias', () => {",
      "    expect(jest.fn()).toBeCalled();",
      "  });",
      "});",
      "",
      "export const helper = 1;",
    ].join("\n");

    const expected = [
      "jest(no-alias-methods)",
      "jest(no-conditional-expect)",
      "jest(no-done-callback)",
      "jest(no-export)",
      "jest(no-standalone-expect)",
      "jest(valid-describe-callback)",
    ];

    const results = await Promise.all(
      VARIANTS.map((variant) =>
        lintWith(
          join(packageRoot, `${variant}.json`),
          `${source}\n`,
          "a.test.tsx",
        ),
      ),
    );

    for (const [index, variant] of VARIANTS.entries()) {
      const result = results[index];
      const jestCodes = [
        ...new Set(
          result.diagnostics
            .map((d) => d.code)
            .filter((code) => code.startsWith("jest(")),
        ),
      ].sort();

      expect(
        jestCodes,
        `${variant}.json reported a different jest rule set`,
      ).toStrictEqual(expected);
    }
  });

  it("mirrors env and globals into an override, in every variant", () => {
    // oxlint's `extends` drops top-level `env` and `globals`. `overrides`
    // survive it, so each variant repeats the two fields in a `files: ["**"]`
    // entry — and repeats them exactly once, however deep the variant chain is.
    // `fixtures/adversarial/extends` proves the behaviour end to end; this
    // asserts the shape that produces it, including for JSON consumers, who
    // have no alternative to `extends`.
    for (const variant of VARIANTS) {
      const json = JSON.parse(
        readFileSync(join(packageRoot, `${variant}.json`), "utf8"),
      );
      const carriers = json.overrides.filter(
        (entry) => entry.files.length === 1 && entry.files[0] === "**",
      );

      expect(
        carriers.length,
        `${variant}.json should carry exactly one env/globals override`,
      ).toBe(1);
      expect(
        json.overrides.indexOf(carriers[0]),
        `${variant}.json should carry it first, so nothing it sets outranks a later entry`,
      ).toBe(0);
      expect(carriers[0].env, `${variant}.json env`).toStrictEqual(json.env);
      expect(
        carriers[0].globals ?? json.globals,
        `${variant}.json globals`,
      ).toStrictEqual(json.globals);
      expect(
        !carriers[0].rules && !carriers[0].plugins,
        `${variant}.json's carrier must set nothing but env/globals`,
      ).toBe(true);
    }
  });

  it("keeps the JSX-handler escape hatch on typescript/no-misused-promises", async () => {
    const base = await import(join(packageRoot, "dist", "base.js"));

    // Dormant until `--type-aware`, so nothing here can lint it. The option is
    // still load-bearing: without it every `onClick={async () => …}` errors the
    // day a repo passes the flag, which is exactly the config change the
    // dormant design promises not to need.
    expect(base.default.rules["typescript/no-misused-promises"]).toStrictEqual([
      "error",
      { checksVoidReturn: { attributes: false } },
    ]);
  });

  it("react catches leaked && JSX via the safe-jsx JS plugin", async () => {
    const result = await lintWith(
      join(packageRoot, "react.json"),
      "export const C = ({ n }: { n: number }) => <div>{n && <span />}</div>;\n",
    );

    expect(
      result.diagnostics.some(
        (d) => d.code === "safe-jsx(jsx-explicit-boolean)",
      ),
      "expected safe-jsx to fire on `n && <span/>`",
    ).toBe(true);
  });
});

/**
 * Lint the named files with a variant, in one run, and return the names
 * filename-case fired on. The rule looks at nothing but each file's own
 * name, so one run over the whole list says the same thing as one run per
 * file and costs one process instead of thirty.
 */
const filenameCaseReports = async (variant, fileNames) => {
  const result = await lintFilesUsing(
    bunLint,
    join(packageRoot, `${variant}.json`),
    Object.fromEntries(
      fileNames.map((fileName) => [fileName, "export default 1;\n"]),
    ),
  );
  // A file the linter skipped would look exactly like a file it passed.
  expect(result.number_of_files).toBe(fileNames.length);

  const reported = new Set(
    result.diagnostics
      .filter((d) => d.code === "unicorn(filename-case)")
      .map((d) => basename(d.filename)),
  );
  // Every diagnostic has to land on a file this call wrote, or the filter
  // below would silently drop it.
  for (const name of reported) {
    expect(fileNames, `unexpected report on ${name}`).toContain(name);
  }
  return fileNames.filter((fileName) => reported.has(fileName));
};

/** Lint one named file with a variant and say whether filename-case fired. */
const reportsFilenameCase = async (variant, fileName) => {
  const reported = await filenameCaseReports(variant, [fileName]);
  return reported.length === 1;
};

/**
 * Turning `unicorn/filename-case` on means every framework that derives
 * behaviour from a filename is now one bad exemption away from a broken app.
 * These assert against a real tree rather than against the comments in the
 * source, because the rule's actual semantics are surprising: it checks
 * only the segment before the *first* dot, it trims leading and trailing
 * underscores, and it rejects nothing but uppercase, spaces and interior
 * underscores — `+not-found.tsx` and `$ref.ts` pass on their own merits, while
 * `[userId].tsx` needs the bracket exemption.
 */
describe.concurrent("unicorn/filename-case exemptions", () => {
  const NEVER_REPORTED = [
    // Next.js App Router reserved files — all already kebab-valid.
    "page.tsx",
    "layout.tsx",
    "loading.tsx",
    "error.tsx",
    "not-found.tsx",
    "global-error.tsx",
    "template.tsx",
    "default.tsx",
    "route.ts",
    "sitemap.ts",
    "robots.ts",
    "manifest.ts",
    "opengraph-image.tsx",
    "apple-icon.tsx",
    "middleware.ts",
    "instrumentation.ts",
    // Pages Router — pass only because leading underscores are trimmed.
    "_app.tsx",
    "_document.tsx",
    // expo-router.
    "_layout.tsx",
    "+not-found.tsx",
    "+html.tsx",
    // Dynamic segments across every file-based router. These are the ones that
    // need the `ignore` entry: the parameter name is camelCase by convention.
    "[postId].tsx",
    "[userId].ts",
    "[...slug].tsx",
    "[[...filters]].tsx",
    // Ordinary code that happens to be fine.
    "use-theme.ts",
    "index.ts",
    "button.test.tsx",
    "theme.ios.ts",
  ];

  for (const variant of VARIANTS) {
    it(`${variant} leaves framework-reserved filenames alone`, async () => {
      const reported = await filenameCaseReports(variant, NEVER_REPORTED);
      expect(
        reported,
        `${variant} would demand a rename of files whose names are a framework contract`,
      ).toStrictEqual([]);
    });

    it(`${variant} still reports ordinary PascalCase and camelCase files`, async () => {
      const [alertBanner, formatDate, buttonStories] = await Promise.all([
        reportsFilenameCase(variant, "AlertBanner.tsx"),
        reportsFilenameCase(variant, "formatDate.ts"),
        reportsFilenameCase(variant, "Button.stories.tsx"),
      ]);
      expect(alertBanner).toBe(true);
      expect(formatDate).toBe(true);
      expect(buttonStories).toBe(true);
    });
  }

  it("exempts App.tsx in the React Native family and nowhere else", async () => {
    const reported = Object.fromEntries(
      await Promise.all(
        VARIANTS.map(async (variant) => [
          variant,
          await reportsFilenameCase(variant, "App.tsx"),
        ]),
      ),
    );

    // Bare RN's `index.js` imports `./App`, and classic Expo points `main` at
    // `node_modules/expo/AppEntry.js` whose `import App from "../../App"` is
    // unreachable from any codemod. On APFS the rename looks fine locally and
    // breaks on the first Linux build.
    for (const variant of ["react-native", "expo"]) {
      expect(reported[variant], `${variant} should exempt App.tsx`).toBe(false);
    }
    for (const variant of ["base", "react", "next"]) {
      expect(
        reported[variant],
        `${variant} has no React Native entry point to protect`,
      ).toBe(true);
    }
  });

  it("keeps the __mocks__ exemption last, in every variant", () => {
    // An `overrides[]` entry that omits `plugins` re-activates category rules
    // for the files it matches, and `unicorn/filename-case` is a `style` rule.
    // So the exemption only holds if nothing broader follows it — hence the
    // duplicated `mocksFilenameCase` at the end of each variant. Assert the
    // outcome, not the arrangement.
    for (const variant of VARIANTS) {
      const { overrides } = JSON.parse(
        readFileSync(join(packageRoot, `${variant}.json`), "utf8"),
      );
      const last = overrides.at(-1);
      expect(
        last.files,
        `${variant}.json does not end with the __mocks__ override`,
      ).toStrictEqual(["**/__mocks__/**"]);
      expect(last.rules["unicorn/filename-case"]).toBe("off");
    }
  });
});

/** One sortable `line:code` entry per diagnostic in a report. */
const summarize = (result) =>
  result.diagnostics
    .map((d) => `${d.labels?.[0]?.span?.line ?? 0}:${d.code}`)
    .sort();

/**
 * Everything above runs under `bun lint`. The JSON files are published as
 * *oxlint* configs, so this runs the real oxlint binary from node_modules once
 * per shipped variant, all five at the same time, over one source that trips
 * built-in rules, an override and (in the React family) both JS plugins. A
 * report coming back proves oxlint accepted every rule and plugin name in the
 * file; the comparison proves `bun lint` reads the same config the same way,
 * which is what lets the rest of this file trust it.
 */
describe("oxlint compatibility", () => {
  const source = [
    'import * as React from "react";',
    'import * as utils from "./utils";',
    "",
    "const first = process.env.FIRST;",
    "",
    "export const C = ({ n }: { n: number }) => (",
    '  <div className={"p-2 " + first}>{n && <span />}</div>',
    ");",
    "export const value = [React, utils];",
    "",
  ].join("\n");

  it("every shipped JSON loads under the real oxlint binary, and bun lint agrees with it", async () => {
    const runs = await Promise.all(
      VARIANTS.map(async (variant) => {
        const configPath = join(packageRoot, `${variant}.json`);
        const [fromOxlint, fromBun] = await Promise.all([
          lintFilesUsing(oxlint(), configPath, { "a.tsx": source }),
          lintFilesUsing(bunLint, configPath, { "a.tsx": source }),
        ]);
        return { variant, fromOxlint, fromBun };
      }),
    );

    for (const { variant, fromOxlint, fromBun } of runs) {
      expect(
        Array.isArray(fromOxlint.diagnostics),
        `oxlint rejected ${variant}.json`,
      ).toBe(true);

      const codes = fromOxlint.diagnostics.map((d) => d.code);
      expect(codes, `${variant}.json under oxlint`).toContain(
        "eslint(no-restricted-properties)",
      );
      // The JS plugin only reports if oxlint resolved and loaded it.
      expect(
        codes.includes("safe-jsx(jsx-explicit-boolean)"),
        `${variant}.json: safe-jsx under oxlint`,
      ).toBe(variant !== "base");

      expect(
        summarize(fromBun),
        `bun lint and oxlint disagree on ${variant}.json`,
      ).toStrictEqual(summarize(fromOxlint));
    }
  });
});
