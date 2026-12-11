/**
 * Adversarial fixture runner. Executes Bun's built-in linter and formatter
 * (`bun lint`, `bun fmt`) against every fixture in this directory and asserts
 * actual vs expected. Exit 0 = everything behaves as recorded.
 *
 * The fixtures' configs are oxlint/oxfmt configs — the published presets stay
 * valid for those tools — and Bun reads them natively. Sections run
 * concurrently; their output is buffered and printed in source order.
 *
 * Usage: bun fixtures/adversarial/run.mjs   (from anywhere)
 *
 *   ADVERSARIAL_ENGINE=oxc bun fixtures/adversarial/run.mjs
 *     runs every case on the real oxlint/oxfmt/tsc binaries instead — the
 *     reference the Bun results are held to.
 */
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const startedAt = performance.now();
const here = import.meta.dirname;
const repoRoot = join(here, "..", "..");
const require_ = createRequire(import.meta.url);
const bin = (pkg, name) =>
  join(
    dirname(require_.resolve(`${pkg}/package.json`, { paths: [repoRoot] })),
    "bin",
    name,
  );
const bunBin = process.execPath;
const oxlintBin = bin("oxlint", "oxlint");
const oxfmtBin = bin("oxfmt", "oxfmt");

/**
 * Which toolchain a case runs on. "bun" is the default; "oxc" is the real
 * oxlint/oxfmt binary. A case passes `OXC_FALLBACK` only where Bun's behavior
 * is known to differ from oxlint's AND the assertion is about oxlint itself —
 * each use carries a comment saying exactly what differs.
 */
const ENGINE = process.env.ADVERSARIAL_ENGINE === "oxc" ? "oxc" : "bun";
const OXC_FALLBACK = "oxc";
const lintCommand = (engine) =>
  engine === "oxc" ? [oxlintBin] : [bunBin, "lint", "--no-script"];
const fmtCommand = (engine) =>
  engine === "oxc" ? [oxfmtBin] : [bunBin, "fmt", "--no-script"];
const fallbacksUsed = new Set();

/** Spawn, collect both streams, never throw on a non-zero exit. */
const run = async (command, cwd) => {
  const proc = Bun.spawn(command, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
};
const engineFor = (requested, why) => {
  if (requested !== OXC_FALLBACK) return ENGINE;
  if (ENGINE !== "oxc") fallbacksUsed.add(why);
  return "oxc";
};
/** Run the linter with arbitrary flags (`--fix`, `--print-config`, …). */
const lintRaw = (cwd, args, { engine, why } = {}) =>
  run([...lintCommand(engineFor(engine, why)), ...args], cwd);
/** Run the linter and parse its JSON report. */
const lint = async (cwd, args, options) => {
  const result = await lintRaw(cwd, ["--format", "json", ...args], options);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `lint ${args.join(" ")} in ${cwd} printed no JSON report (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
};
const fmt = (cwd, args, { engine, why } = {}) =>
  run([...fmtCommand(engineFor(engine, why)), ...args], cwd);

/**
 * Where to lint `src` under a config file that is not the directory's
 * `oxlint.config.mts`.
 *
 * oxlint takes any file name through `-c`. `bun lint -c` decides the config's
 * dialect from the base name: only `oxlint.config.*` (and JSON) is read as an
 * oxlint config, anything else — `flat.config.mts`, `plugin-only.config.mts` —
 * is validated as an ESLint flat config and rejected on `jsPlugins`, whatever
 * `--flavor` says. So for Bun the config is staged, under the one name it
 * reads, next to a copy of `src`, and linted from there with no `-c` at all.
 * Same config, same files, same paths relative to the config.
 */
const withConfig = (dir, config) => {
  if (ENGINE === "oxc") {
    return { cwd: dir, args: ["-c", config], cleanup: () => {} };
  }
  const cwd = join(dir, `work-${config.replace(/\.config\.mts$/, "")}`);
  rmSync(cwd, { recursive: true, force: true });
  mkdirSync(cwd, { recursive: true });
  copyFileSync(join(dir, config), join(cwd, "oxlint.config.mts"));
  cpSync(join(dir, "src"), join(cwd, "src"), { recursive: true });
  return {
    cwd,
    args: [],
    cleanup: () => rmSync(cwd, { recursive: true, force: true }),
  };
};

const sections = [];
/**
 * Register a section and start it immediately. Its checks are buffered so the
 * report reads in source order however the sections interleave.
 */
const section = (title, body) => {
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok: Boolean(ok), detail });
  };
  sections.push({ title, checks, done: body(check) });
};
const codes = (report, file) =>
  report.diagnostics
    .filter((d) => !file || d.filename.endsWith(file))
    .map((d) => d.code);
const diag = (report, file, code) =>
  report.diagnostics.filter(
    (d) => d.filename.endsWith(file) && d.code === code,
  );
const line = (d) => d.labels?.[0]?.span?.line ?? 0;
/**
 * 1-based line of `needle` in a fixture file. Assertions about which *case* in a
 * fixture fired have to be anchored to the source, not to a literal line number
 * — oxfmt sorts the imports in these files and moves them around.
 */
const lineOf = (dir, file, needle) => {
  const lines = readFileSync(join(here, dir, "src", file), "utf8").split("\n");
  const index = lines.findIndex((text) => text.includes(needle));
  if (index === -1) throw new Error(`${file}: no line contains ${needle}`);
  return index + 1;
};

// ---------------------------------------------------------------- base ----
section("[base] default preset, no opt-ins", async (check) => {
  const r = await lint(join(here, "base"), ["src"]);
  const env = diag(r, "env-access.ts", "eslint(no-restricted-properties)");
  check("process.env access fires twice", env.length === 2);
  check(
    "process.env ban carries the custom message",
    env.every((d) => (d.help ?? "").includes("validated env module")),
  );
  check(
    "env.ts is exempt from the process.env ban",
    codes(r, "env.ts").length === 0,
    `got: ${codes(r, "env.ts").join(", ") || "none"}`,
  );
  check(
    "nested ternary fires",
    codes(r, "nested-ternary.ts").includes("eslint(no-nested-ternary)"),
  );
  check(
    "unused import fires",
    codes(r, "unused-import.ts").includes("eslint(no-unused-vars)"),
  );
  check(
    "for..in fires guard-for-in (closest thing to the old ForInStatement ban)",
    codes(r, "for-in.ts").includes("eslint(guard-for-in)"),
  );
  check(
    "with statement fires no-with",
    codes(r, "with-stmt.js").includes("eslint(no-with)"),
  );
  const magic = r.diagnostics.filter((d) => d.code.startsWith("magic("));
  check(
    "vi.mock / api.useQuery do NOT fire under the default preset",
    magic.length === 0,
    magic.map((d) => d.code).join(", "),
  );

  // unicorn/filename-case, on in `base` since 2026-07-27.
  const cased = r.diagnostics.filter(
    (d) => d.code === "unicorn(filename-case)",
  );
  check(
    "filename-case fires on BadFileName.ts and nothing else",
    cased.length === 1 && cased[0].filename.endsWith("BadFileName.ts"),
    cased.map((d) => d.filename).join(", ") || "none",
  );
  check(
    "the diagnostic carries the rename target magic-kebab reads",
    (cased[0]?.help ?? "").includes("'bad-file-name.ts'"),
    cased[0]?.help ?? "no diagnostic",
  );
  check(
    "[postId].tsx is exempt (route parameter, not a word)",
    !cased.some((d) => d.filename.includes("[postId]")),
  );
  check(
    "__mocks__/AsyncStorage.ts is exempt (the package names the file)",
    !cased.some((d) => d.filename.includes("__mocks__")),
  );

  // ---- rule dispositions reversed after the 1.0.0 consumer reports ----
  check(
    "unicorn/no-array-reverse is off (its autofix needs ES2023; base pins ES2022)",
    !codes(r, "array-reverse.ts").includes("unicorn(no-array-reverse)"),
    codes(r, "array-reverse.ts").join(", ") || "none",
  );
  check(
    "unicorn/catch-error-name leaves a `{ cause }` binding alone",
    !codes(r, "error-cause.ts").includes("unicorn(catch-error-name)"),
    codes(r, "error-cause.ts").join(", ") || "none",
  );
  const typeShape = diag(
    r,
    "type-shape.ts",
    "typescript(consistent-type-definitions)",
  );
  check(
    "consistent-type-definitions prefers `type`: the interface is reported, the alias is not",
    typeShape.length === 1 &&
      line(typeShape[0]) ===
        lineOf("base", "type-shape.ts", "export interface WrongWayRound"),
    typeShape.map(line).join(", ") || "none",
  );
  const titles = diag(r, "titles.test.ts", "jest(valid-title)");
  check(
    "jest/valid-title fires on the 3 real offenders, not on identifier-shaped titles",
    titles.length === 3,
    titles.map(line).join(", ") || "none",
  );
  check(
    '`describe("itemsToChunks")` and `describe("shouldRetry")` pass (the \\b fix)',
    titles.every(
      (d) =>
        line(d) !== lineOf("base", "titles.test.ts", '"itemsToChunks"') &&
        line(d) !== lineOf("base", "titles.test.ts", '"shouldRetry"'),
    ),
    titles.map(line).join(", "),
  );

  // unicorn/prefer-export-from: off, because its suggestion fixer deletes every
  // statement between the first and last re-export. Assert both halves — the
  // rule is silent, AND running the destructive flag changes nothing.
  check(
    "unicorn/prefer-export-from does not fire on a derived-export barrel",
    !codes(r, "derived-reexport.ts").includes("unicorn(prefer-export-from)"),
    codes(r, "derived-reexport.ts").join(", ") || "none",
  );
  {
    const target = join(here, "base", "src", "derived-reexport.ts");
    const before = readFileSync(target, "utf8");
    // A non-zero exit is fine — other diagnostics may remain.
    await lintRaw(join(here, "base"), [
      "--fix-suggestions",
      "src/derived-reexport.ts",
    ]);
    const after = readFileSync(target, "utf8");
    if (after !== before) writeFileSync(target, before, "utf8");
    check(
      "`--fix-suggestions` no longer deletes the derived exports (M18)",
      after === before,
      after.includes("TIMEOUT_SECONDS")
        ? "file was rewritten"
        : "TIMEOUT_SECONDS was DELETED",
    );
  }
});

// --------------------------------------------------------------- optin ----
section(
  "[optin] base + the opt-in magic rules, and the same tree with none of them",
  async (check) => {
    const pluginOnly = withConfig(
      join(here, "optin"),
      "plugin-only.config.mts",
    );
    const [r, off] = await Promise.all([
      lint(join(here, "optin"), ["src"]),
      // The opt-in guarantee, executed: same preset, same files, plugin loaded,
      // no `magic/*` rule named in the config.
      lint(pluginOnly.cwd, [...pluginOnly.args, "src"]),
    ]).finally(pluginOnly.cleanup);
    const mocks = diag(r, "mocks.test.ts", "magic(no-module-mocks)");
    check(
      "vi.mock + jest.mock + conditional vi.mock all fire",
      mocks.length === 3,
    );
    check(
      "conditional mock uses the hoisting message",
      mocks.some((d) => d.message.includes("inside a conditional")),
    );
    check(
      "vi.mock outside a test file does not fire",
      diag(r, "not-a-test.ts", "magic(no-module-mocks)").length === 0,
    );
    const suspense = diag(
      r,
      "trpc-usequery.ts",
      "magic(prefer-suspense-query)",
    );
    check(
      "useQuery fires on api + trpc roots only (2 hits, not 4)",
      suspense.length === 2,
      `got ${suspense.length}`,
    );

    const classnames = diag(
      r,
      "manual-classname.tsx",
      "magic(no-manual-classname)",
    );
    check(
      "no-manual-classname fires on the 6 hand-composed classNames",
      classnames.length === 6,
      `got ${classnames.length}: ${classnames.map(line).join(", ")}`,
    );
    check(
      "the SIDE_CLASS splice gets the cva/tv message, through a const and inline",
      classnames.filter((d) => d.message.includes("`SIDE_CLASS`")).length === 2,
      classnames.map((d) => d.message.slice(0, 40)).join(" | "),
    );
    const composed = lineOf(
      "optin",
      "manual-classname.tsx",
      "--- NOT reported",
    );
    check(
      "cn(), a cva result, literals, static templates, `||`/`??` and other attributes are silent",
      classnames.every((d) => line(d) < composed),
      classnames.map(line).join(", "),
    );

    const stillOn = off.diagnostics.filter((d) => d.code.startsWith("magic("));
    check(
      "with the plugin loaded but no magic rule named, every magic rule is silent",
      stillOn.length === 0,
      stillOn.map((d) => d.code).join(", "),
    );

    // And the same claim at the config level: no preset a consumer installs may
    // name a `magic/*` rule, or "opt-in" is a docs promise rather than a fact.
    const preset = (variant) =>
      JSON.parse(
        readFileSync(
          join(repoRoot, "packages", "oxlint-config", variant),
          "utf8",
        ),
      );
    const named = ["base", "react", "react-native", "next", "expo"].flatMap(
      (variant) => {
        const config = preset(`${variant}.json`);
        return [
          ...Object.keys(config.rules ?? {}),
          ...(config.overrides ?? []).flatMap((o) =>
            Object.keys(o.rules ?? {}),
          ),
        ].filter((rule) => rule.startsWith("magic/"));
      },
    );
    check(
      "no emitted preset names a magic/* rule at all",
      named.length === 0,
      named.join(", "),
    );
  },
);

// ------------------------------------------------------------- shopify ----
section(
  "[shopify] every @shopify rule's disposition, executed",
  async (check) => {
    const r = await lint(join(here, "shopify"), ["src"]);

    // --- ported into magic-oxlint-plugin ---
    const early = diag(r, "early-return.ts", "magic(prefer-early-return)");
    check(
      "prefer-early-return fires on a wrapped body and a braceless expression",
      early.length === 2,
      `got ${early.length}`,
    );
    const guards = lineOf("shopify", "early-return.ts", "export const bail");
    check(
      "a braceless `return` / `throw` consequent is NOT reported (fidelity fix)",
      !early.some((d) => line(d) >= guards),
      early.map(line).join(", "),
    );

    const ancestor = diag(
      r,
      "ancestor-import.ts",
      "magic(no-ancestor-directory-import)",
    );
    check(
      "no-ancestor-directory-import fires on 3 imports + 2 re-exports",
      ancestor.length === 5,
      `got ${ancestor.length}`,
    );
    check(
      "`../elsewhere/index.ts` is NOT reported — it goes down, not up",
      !ancestor.some((d) => d.message.includes("elsewhere")),
    );

    const autocomplete = diag(
      r,
      "autocomplete.tsx",
      "magic(react-require-autocomplete)",
    );
    check(
      "react-require-autocomplete fires on <input type=email> and a listed component",
      autocomplete.length === 2 &&
        autocomplete.some((d) => d.message.includes("<TextField>")),
      `got ${autocomplete.length}`,
    );
    const silent = lineOf(
      "shopify",
      "autocomplete.tsx",
      'autoComplete="current',
    );
    check(
      "an explicit autoComplete, a checkbox, a spread and a computed type are all silent",
      autocomplete.every((d) => line(d) < silent),
      autocomplete.map(line).join(", "),
    );

    const strictReturn = diag(
      r,
      "strict-return.ts",
      "magic(react-hooks-strict-return)",
    );
    check(
      "react-hooks-strict-return fires once, on the 4-tuple hook",
      strictReturn.length === 1 &&
        strictReturn[0].message.includes("`useCounter`"),
      `got ${strictReturn.length}`,
    );
    check(
      "an object return and a non-hook function are NOT reported",
      !strictReturn.some(
        (d) =>
          d.message.includes("useNamed") || d.message.includes("buildTuple"),
      ),
    );

    // --- covered natively, wired from the plugin README's snippets ---
    const full = diag(r, "full-import.ts", "eslint(no-restricted-imports)");
    check(
      "restrict-full-import: `importNames: [default]` catches both spellings",
      full.length === 2,
      `got ${full.length}`,
    );
    const deepImport = lineOf(
      "shopify",
      "full-import.ts",
      "lodash/debounce.js",
    );
    check(
      "`import { debounce } from 'lodash/debounce.js'` is left alone",
      full.every((d) => line(d) !== deepImport),
      full.map(line).join(", "),
    );

    const namespaced = diag(r, "namespace.ts", "import(no-namespace)");
    check(
      "no-namespace-imports: only node:path is reported; react + @radix-ui pass",
      namespaced.length === 1 &&
        line(namespaced[0]) === lineOf("shopify", "namespace.ts", "node:path"),
      namespaced.map(line).join(", "),
    );

    const boundary = diag(
      r,
      "component-boundary.ts",
      "eslint(no-restricted-imports)",
    );
    check(
      "strict-component-boundaries: `patterns` reports the deep reach, not the entry point",
      boundary.length === 1 &&
        boundary[0].help?.includes("Import from its entry point"),
      `got ${boundary.length}`,
    );

    const literals = diag(r, "literals.tsx", "react(jsx-no-literals)");
    const hardcoded = lineOf("shopify", "literals.tsx", "Hardcoded copy");
    check(
      "jsx-no-hardcoded-content: only the untranslatable copy is reported",
      literals.length === 1,
      literals.map(line).join(", "),
    );
    check(
      "allowedStrings, elementOverrides.allowElement and ignoreProps all hold",
      literals.every((d) => line(d) === hardcoded),
      `expected line ${hardcoded}, got ${literals.map(line).join(", ")}`,
    );
  },
);

// --------------------------------------------------------------- react ----
section("[react] safe-jsx trip + --fix", async (check) => {
  const reactDir = join(here, "react");
  const srcReport = lint(reactDir, ["src/leaked-jsx.tsx"]);

  const workDir = join(reactDir, "work");
  mkdirSync(workDir, { recursive: true });
  const fixCopy = join(workDir, "leaked-jsx.tsx");
  copyFileSync(join(reactDir, "src", "leaked-jsx.tsx"), fixCopy);
  // A non-zero exit is fine — diagnostics may remain.
  await lintRaw(reactDir, ["--fix", "work/leaked-jsx.tsx"]);
  const afterOne = readFileSync(fixCopy, "utf8");

  const r = await srcReport;
  check(
    "leaked && JSX fires safe-jsx(jsx-explicit-boolean)",
    codes(r, "leaked-jsx.tsx").includes("safe-jsx(jsx-explicit-boolean)"),
  );

  check(
    "--fix rewrites to Boolean(items.length) &&",
    afterOne.includes("Boolean(items.length) &&"),
  );
  const rFixed = await lint(reactDir, ["work/leaked-jsx.tsx"]);
  check(
    "safe-jsx no longer fires after --fix",
    !codes(rFixed, "leaked-jsx.tsx").includes("safe-jsx(jsx-explicit-boolean)"),
  );
  // Pass 1 leaves unicorn/explicit-length-check on Boolean(items.length); a
  // second --fix pass converges to `items.length > 0` and zero diagnostics.
  await lintRaw(reactDir, ["--fix", "work/leaked-jsx.tsx"]);
  const rConverged = await lint(reactDir, ["work/leaked-jsx.tsx"]);
  check(
    "second --fix pass converges to zero diagnostics",
    rConverged.diagnostics.length === 0 &&
      readFileSync(fixCopy, "utf8").includes("items.length > 0 &&"),
  );
  rmSync(workDir, { recursive: true, force: true });
});

// -------------------------------------------------------- react-native ----
section(
  "[react-native] variant + README restricted-imports snippet",
  async (check) => {
    const rnDir = join(here, "react-native");
    const rnWork = join(rnDir, "work");
    const arrayCopy = join(rnWork, "single-element-arrays.tsx");
    // The fix runs on a copy outside `src`, so it shares the wall-clock with the
    // lint of the tree. A non-zero exit is fine — no-inline-styles has no fixer
    // and remains.
    const fixRun = (async () => {
      mkdirSync(rnWork, { recursive: true });
      copyFileSync(join(rnDir, "src", "single-element-arrays.tsx"), arrayCopy);
      await lintRaw(rnDir, ["--fix", "work/single-element-arrays.tsx"]);
      const fixed = readFileSync(arrayCopy, "utf8");
      const report = await lint(rnDir, ["work/single-element-arrays.tsx"]);
      rmSync(rnWork, { recursive: true, force: true });
      return { fixed, report };
    })();
    const [r, { fixed, report: rArrays }] = await Promise.all([
      lint(rnDir, ["src"]),
      fixRun,
    ]);
    const restricted = diag(
      r,
      "restricted.tsx",
      "eslint(no-restricted-imports)",
    );
    check("three restricted imports fire", restricted.length === 3);
    const helpFor = (name) =>
      restricted.find((d) => d.message.includes(`'${name}'`))?.help ?? "";
    check(
      "TouchableOpacity gets the PressableArea message",
      helpFor("TouchableOpacity").includes("PressableArea"),
    );
    check(
      "TouchableHighlight gets the PressableArea message",
      helpFor("TouchableHighlight").includes("PressableArea"),
    );
    check(
      "Image gets its OWN message (per-entry messages work)",
      helpFor("Image").includes("@/components/Image"),
    );
    check(
      "View is not flagged",
      !restricted.some((d) => d.message.includes("'View'")),
    );
    // The four react-native/* rules are magic-oxlint-plugin's ports, wired under
    // the same `react-native` namespace so rule ids and disable comments did not
    // move. These assertions are the parity contract: counts, and the line the
    // silence starts on.
    const inline = diag(
      r,
      "inline-style.tsx",
      "react-native(no-inline-styles)",
    );
    check(
      "the react-native jsPlugin loads and no-inline-styles fires 8 times",
      inline.length === 8,
      `got ${inline.length}`,
    );
    const inlineSilent = lineOf(
      "react-native",
      "inline-style.tsx",
      "SILENT FROM",
    );
    check(
      "…and every near-miss below it is silent (empty object, reference, array of\n        references, identifier value, spread, non-literal conditional, nested\n        object, string attribute, valueless attribute)",
      inline.every((d) => line(d) < inlineSilent),
      inline.map(line).join(", "),
    );
    check(
      "a valueless `style` attribute does not take the plugin host down with it",
      !r.diagnostics.some((d) => d.message.includes("Error running JS plugin")),
    );
    check(
      "no-color-literals fires on the inline hex too",
      diag(r, "inline-style.tsx", "react-native(no-color-literals)").length ===
        1,
    );

    const colors = diag(
      r,
      "color-literals.tsx",
      "react-native(no-color-literals)",
    );
    check(
      "no-color-literals fires 6 times: 3 inline, 3 inside StyleSheet.create",
      colors.length === 6,
      `got ${colors.length}`,
    );
    const decoy = lineOf(
      "react-native",
      "color-literals.tsx",
      "NotAStyleSheet =",
    );
    check(
      "`colour`, a token value, a non-literal conditional, a fake StyleSheet and\n        StyleSheet.compose are all silent",
      !colors.some((d) => line(d) >= decoy) &&
        !colors.some((d) => d.message.includes("colour")),
      colors.map(line).join(", "),
    );

    const arrays = diag(
      r,
      "single-element-arrays.tsx",
      "react-native(no-single-element-style-arrays)",
    );
    check(
      "no-single-element-style-arrays fires twice",
      arrays.length === 2,
      `got ${arrays.length}`,
    );
    const exact = lineOf("react-native", "single-element-arrays.tsx", "SILENT");
    check(
      "a 2-element array, an empty array, `contentContainerStyle` and a bare\n        reference are silent — this rule matches `style` exactly, unlike\n        no-inline-styles",
      arrays.every((d) => line(d) < exact),
      arrays.map(line).join(", "),
    );

    // The rule is `fixable: "code"` upstream and here. The fix is what a repo
    // actually runs, so it is checked rather than assumed.
    check(
      "--fix unwraps both single-element arrays in one pass",
      fixed.includes("style={sheet.row} />") &&
        fixed.includes("style={{ padding: 9 }} />") &&
        !fixed.includes("style={[sheet.row]}"),
    );
    check(
      "…and the rule no longer fires on the fixed file",
      diag(
        rArrays,
        "single-element-arrays.tsx",
        "react-native(no-single-element-style-arrays)",
      ).length === 0,
    );

    const unused = diag(
      r,
      "unused-styles.tsx",
      "react-native(no-unused-styles)",
    );
    check(
      "no-unused-styles fires 3 times and leaves `used` alone",
      unused.length === 3 && !unused.some((d) => d.message.endsWith(".used")),
      unused.map((d) => d.message).join(", "),
    );
    check(
      "a deep access, a computed access and a same-named property on another\n        object all fail to mark an entry as used",
      ["neverReferenced", "deepAccessOnly", "computedAccessOnly"].every(
        (entry) => unused.some((d) => d.message.endsWith(`.${entry}`)),
      ),
      unused.map((d) => d.message).join(", "),
    );
    check(
      "the component gate holds: a sheet in a file with no component is silent",
      diag(
        r,
        "unused-styles-no-component.tsx",
        "react-native(no-unused-styles)",
      ).length === 0,
      codes(r, "unused-styles-no-component.tsx").join(", ") || "none",
    );
  },
);

// ---------------------------------------------------------------- next ----
section(
  "[next] App Router file conventions the preset promises to exempt",
  async (check) => {
    const r = await lint(join(here, "next"), ["src"]);

    check(
      "middleware.ts keeps its plain-string matcher (unicorn/prefer-string-raw off)",
      !codes(r, "middleware.ts").includes("unicorn(prefer-string-raw)"),
      codes(r, "middleware.ts").join(", ") || "none",
    );
    check(
      "`export default async () => {}` passes in an App Router page",
      !codes(r, "page.tsx").includes("import(no-anonymous-default-export)"),
      codes(r, "page.tsx").join(", ") || "none",
    );
    check(
      "`export default function Layout()` passes in an App Router layout",
      !codes(r, "layout.tsx").includes("react(function-component-definition)"),
      codes(r, "layout.tsx").join(", ") || "none",
    );
    check(
      "the Pages Router keeps the same exemptions",
      codes(r, "legacy.tsx").length === 0,
      codes(r, "legacy.tsx").join(", ") || "none",
    );
    check(
      "the whole App Router fixture is clean — no page shape is left unlintable",
      r.diagnostics.length === 0,
      r.diagnostics.map((d) => `${d.filename}:${d.code}`).join(", "),
    );
  },
);

// ------------------------------------------------------------ override ----
section(
  "[override] can a consumer turn off a rule the preset sets inside an override?",
  async (check) => {
    const r = await lint(join(here, "override"), ["src"]);
    const withoutPlugins = diag(r, "no-plugins.test.ts", "jest(valid-title)");
    const withPlugins = diag(r, "with-plugins.test.ts", "jest(valid-title)");

    check(
      "an override entry that omits `plugins` cannot switch a jest rule off",
      withoutPlugins.length === 1,
      `got ${withoutPlugins.length} — if this is 0, oxlint changed and the README Gotchas bullet is stale`,
    );
    check(
      "repeating the plugin list via `testFilePlugins` makes the same `off` work",
      withPlugins.length === 0,
      withPlugins.map((d) => d.code).join(", "),
    );
  },
);

// ------------------------------------------------------------- extends ----
section(
  "[extends] what oxlint's `extends` really carries, and what it drops",
  async (check) => {
    const dir = join(here, "extends");
    const flatAt = withConfig(dir, "flat.config.mts");
    const extendsAt = withConfig(dir, "extends.config.mts");
    const lintAt = (at) => lint(at.cwd, [...at.args, "src"]);
    // `bun lint --print-config` takes the file to resolve the config for (as
    // ESLint's does); oxlint's takes none and prints the root config.
    const printed = async (at) => {
      const result = await lintRaw(at.cwd, [
        ...at.args,
        ...(ENGINE === "oxc"
          ? ["--print-config"]
          : ["--print-config", "src/options.ts"]),
      ]);
      return JSON.parse(result.stdout);
    };
    // OXC_FALLBACK. The README Gotcha this guards is about oxlint's own printer,
    // and Bun's differs: under `extends`, oxlint prints
    // `"typescript/consistent-type-definitions": "deny"` (options lost) where
    // `bun lint --print-config` prints `["deny", ["type"]]` (options kept). Both
    // print `"categories": {}`. So the oxlint claim is checked on oxlint, and
    // Bun's own output is asserted separately below.
    const oxlintPrintedExtends = async () => {
      const result = await lintRaw(
        dir,
        ["-c", "extends.config.mts", "--print-config"],
        {
          engine: OXC_FALLBACK,
          why: "[extends] --print-config under-reports `extends` — oxlint's printer drops rule options, bun's keeps them",
        },
      );
      return JSON.parse(result.stdout);
    };
    const [flat, extended, printedFlat, bunPrintedExtends, printedExtends] =
      await Promise.all([
        lintAt(flatAt),
        lintAt(extendsAt),
        printed(flatAt),
        ENGINE === "oxc" ? undefined : printed(extendsAt),
        oxlintPrintedExtends(),
      ]).finally(() => {
        flatAt.cleanup();
        extendsAt.cleanup();
      });

    // 1.2.0: `env` and `globals` are mirrored into a `files: ["**"]` override,
    // because overrides survive `extends` and the top-level fields do not. Both
    // assignments are to read-only globals — one from `env.browser`, one from the
    // react-native preset's `globals`.
    const assigns = (report) =>
      diag(report, "globals.js", "eslint(no-global-assign)").length;
    check(
      "no-global-assign fires twice under the supported form",
      assigns(flat) === 2,
      `got ${assigns(flat)}`,
    );
    check(
      "…and twice under `extends` too — env/globals now survive it (M1)",
      assigns(extended) === 2,
      `got ${assigns(extended)}`,
    );

    // The three things `--print-config` claims `extends` loses and it does not.
    for (const [what, file, code] of [
      ["categories", "category-only.ts", "typescript(array-type)"],
      ["rule options", "options.ts", "typescript(consistent-type-definitions)"],
    ]) {
      check(
        `${what} survive \`extends\` (contradicting --print-config)`,
        diag(extended, file, code).length === 1 &&
          diag(flat, file, code).length === 1,
        `flat ${diag(flat, file, code).length}, extends ${diag(extended, file, code).length}`,
      );
    }
    check(
      "`unicorn/filename-case`'s ignore list survives `extends`",
      codes(extended, "[postId].ts").length === 0,
      codes(extended, "[postId].ts").join(", "),
    );

    // The one that is real, and the reason `extends` stays undocumented.
    check(
      "the supported form applies `**/generated/**` from ignorePatterns",
      codes(flat, "generated/ignored.ts").length === 0,
      codes(flat, "generated/ignored.ts").join(", "),
    );
    check(
      "`extends` still drops ignorePatterns — generated/ gets linted",
      codes(extended, "generated/ignored.ts").length > 0,
      "0 diagnostics here means oxlint fixed `extends`; the README warning would be stale",
    );

    // And why --print-config cannot be used to audit any of the above.
    check(
      "--print-config renders the supported form in full",
      Object.keys(printedFlat.categories ?? {}).length > 0 &&
        Array.isArray(
          printedFlat.rules["typescript/consistent-type-definitions"],
        ),
    );
    check(
      "--print-config under-reports `extends`: empty categories, bare rule entries",
      Object.keys(printedExtends.categories ?? {}).length === 0 &&
        printedExtends.rules["typescript/consistent-type-definitions"] ===
          "deny",
      "if this fails, oxlint fixed the printer and the README Gotcha is stale",
    );
    if (bunPrintedExtends) {
      const rule =
        bunPrintedExtends.rules["typescript/consistent-type-definitions"];
      check(
        "`bun lint --print-config` under `extends`: categories empty too, rule options kept",
        Object.keys(bunPrintedExtends.categories ?? {}).length === 0 &&
          Array.isArray(rule) &&
          rule[0] === "deny",
        `categories ${JSON.stringify(bunPrintedExtends.categories)}, rule ${JSON.stringify(rule)}`,
      );
    }
  },
);

// --------------------------------------------------------------- clean ----
section(
  "[clean] false-positive guard under every emitted JSON variant",
  async (check) => {
    const variants = ["base", "react", "react-native", "next", "expo"];
    const reports = await Promise.all(
      variants.map((variant) =>
        lint(repoRoot, [
          "-c",
          `packages/oxlint-config/${variant}.json`,
          "--disable-nested-config",
          "fixtures/adversarial/clean/src/clean.tsx",
        ]),
      ),
    );
    for (const [index, variant] of variants.entries()) {
      const r = reports[index];
      check(
        `clean.tsx is clean under ${variant}`,
        r.diagnostics.length === 0,
        r.diagnostics.map((d) => d.code).join(", "),
      );
    }
  },
);

// -------------------------------------------------------------- format ----
section(
  "[format] oxfmt house style + import sorting edge cases",
  async (check) => {
    const fmtDir = join(here, "format");
    const workDir = join(fmtDir, "work");
    mkdirSync(workDir, { recursive: true });
    for (const [input, output] of [
      ["import-sort.tsx.txt", "import-sort.tsx"],
      ["doc-comment.tsx.txt", "doc-comment.tsx"],
      ["house-style.ts.txt", "house-style.ts"],
    ]) {
      copyFileSync(join(fmtDir, "inputs", input), join(workDir, output));
    }
    // The files are named one by one, not as `work`: the directory is in the
    // repo's .gitignore, and `bun fmt` honors the .gitignore of every ancestor
    // up to the repository root for a directory argument (oxfmt reads only the
    // one in the working directory, so `oxfmt work` formats them). Both format
    // a file that is named explicitly.
    const workFiles = [
      "work/import-sort.tsx",
      "work/doc-comment.tsx",
      "work/house-style.ts",
    ];
    // Regression guard for the prefix syntax itself: ~/ @/ # all classify as
    // internal and land after external. Independent of `work/`, so it runs
    // alongside it.
    const probe = join(fmtDir, "prefix-fix", "internal-probe.ts");
    writeFileSync(
      probe,
      'import { z } from "zod";\nimport { a } from "~/alpha";\nimport { b } from "@/bravo";\nimport { c } from "#charlie";\n\nexport const all = [z, a, b, c];\n',
    );
    const [written, probed] = await Promise.all([
      fmt(fmtDir, workFiles),
      fmt(join(fmtDir, "prefix-fix"), ["internal-probe.ts"]),
    ]);
    for (const result of [written, probed]) {
      if (result.exitCode !== 0) {
        throw new Error(
          `formatter exited ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
    }

    const house = readFileSync(join(workDir, "house-style.ts"), "utf8");
    check(
      "single quotes become double quotes",
      house.includes('"single quotes here"'),
    );
    check(
      "long signature wraps at printWidth 80 (not oxfmt's default 100)",
      house.includes("(\n  alpha: string,"),
    );

    const docs = readFileSync(join(workDir, "doc-comment.tsx"), "utf8");
    check(
      "glued doc comment travels with its import when sorted (documented gotcha)",
      docs.indexOf("useState") < docs.indexOf("File-level doc comment") &&
        docs.indexOf("File-level doc comment") < docs.indexOf('from "zod"'),
    );

    const sorted = readFileSync(join(workDir, "import-sort.tsx"), "utf8");
    const importLines = sorted
      .split("\n")
      .filter((l) => l.startsWith("import "));
    const pos = (needle) => importLines.findIndex((l) => l.includes(needle));
    check(
      "type group before react-type custom group",
      pos("ZodSchema") === 0 && pos("ReactNode") === 1,
    );
    check(
      "builtin before react before external",
      pos("node:fs/promises") < pos("useState") &&
        pos("useState") < pos("{ z }"),
    );
    check(
      "side-effect imports keep their ordinal positions (sortSideEffects: false)",
      pos('"./polyfill"') === 2 && pos('"./globals.css"') === 8,
      `polyfill@${pos('"./polyfill"')} globals.css@${pos('"./globals.css"')}`,
    );
    // ianvs order: "@/lib/helper" is value-internal and must sort AFTER external
    // "zod", in its own group. This only holds because internalPattern is
    // written as PREFIXES ("@/"), not perfectionist globs ("@/**") — globs match
    // nothing and silently demote every alias to value-external.
    check(
      "@/ alias sorts as internal, after external",
      pos("@/lib/helper") > pos("{ z }"),
      `@/lib/helper@${pos("@/lib/helper")} zod@${pos("{ z }")}`,
    );

    const fixed = readFileSync(probe, "utf8");
    check(
      'prefix-syntax internalPattern (["~/", "@/", "#"]) groups aliases as internal',
      fixed.indexOf('"zod"') < fixed.indexOf('"#charlie"') &&
        fixed.indexOf('"#charlie"') < fixed.indexOf('"@/bravo"') &&
        fixed.indexOf('"@/bravo"') < fixed.indexOf('"~/alpha"'),
    );

    // Idempotency: a second run must change nothing.
    const second = await fmt(fmtDir, ["--check", ...workFiles]);
    check(
      "formatting is idempotent (second run --check passes)",
      second.exitCode === 0,
      second.exitCode === 0
        ? ""
        : (second.stderr.trim() || second.stdout.trim()).split("\n")[0],
    );
  },
);

// ----------------------------------------------------------- typecheck ----
section(
  "[typecheck] the README's own config files, compiled against oxlint's types",
  async (check) => {
    const command =
      ENGINE === "oxc"
        ? [
            bunBin,
            join(
              dirname(
                require_.resolve("typescript/package.json", {
                  paths: [repoRoot],
                }),
              ),
              "bin",
              "tsc",
            ),
            "--noEmit",
            "-p",
            "typecheck",
          ]
        : [bunBin, "check", "--no-script", "-p", "typecheck"];
    const result = await run(command, here);
    const ok = result.exitCode === 0;
    const output = ok
      ? ""
      : `${result.stdout}${result.stderr}`.trim().split("\n")[0];
    check(
      "every variant's README snippet is assignable to oxlint's OxlintConfig",
      ok,
      output,
    );
  },
);

// -------------------------------------------------------------- report ----
const settled = await Promise.allSettled(sections.map((s) => s.done));
const results = [];
for (const [index, { title, checks }] of sections.entries()) {
  process.stdout.write(`\n${title}\n`);
  const outcome = settled[index];
  if (outcome.status === "rejected") {
    checks.push({
      name: `${title} ran to completion`,
      ok: false,
      detail: String(outcome.reason?.message ?? outcome.reason),
    });
  }
  for (const { name, ok, detail } of checks) {
    results.push({ name, ok, detail });
    process.stdout.write(
      `  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}\n`,
    );
  }
}

const failed = results.filter((r) => !r.ok);
const elapsed = Math.round(performance.now() - startedAt);
process.stdout.write(
  `\n${results.length - failed.length}/${results.length} expectations hold (${ENGINE === "oxc" ? "oxlint + oxfmt + tsc" : "bun lint + bun fmt + bun check"}, ${elapsed}ms)\n`,
);
if (fallbacksUsed.size > 0) {
  process.stdout.write(
    `${fallbacksUsed.size} case(s) ran on the oxlint/oxfmt binary instead of Bun:\n`,
  );
  for (const why of fallbacksUsed) process.stdout.write(`  - ${why}\n`);
}
if (failed.length > 0) {
  for (const f of failed) process.stdout.write(`  FAILED: ${f.name}\n`);
  process.exit(1);
}
