import { describe, expect, it } from "bun:test";
import { lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require_ = createRequire(import.meta.url);

const packageRoot = join(import.meta.dirname, "..");

/**
 * The formatter this repo runs. `bun fmt` reads `.oxfmtrc.json` natively,
 * import-sort groups included, and starts in a fraction of oxfmt's time, so
 * every behavioural test below goes through it.
 */
const bunFmt = [process.execPath, "fmt", "--no-script"];

/**
 * The formatter this config is published for. Only the compatibility test at
 * the bottom of this file spawns it.
 */
const oxfmt = () => [
  join(
    dirname(require_.resolve("oxfmt/package.json", { paths: [packageRoot] })),
    "bin",
    "oxfmt",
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

/** Spawn a command and collect what it printed. Never throws on exit code. */
const spawn = async (command, cwd) => {
  const { stdout, stderr, exitCode } = await spawnAndCollect(command, cwd);
  return { code: exitCode, stdout, stderr };
};

/** Spawn a command that is expected to succeed, as `execFileSync` would. */
const spawnOrThrow = async (command, cwd) => {
  const result = await spawn(command, cwd);
  if (result.code !== 0) {
    throw new Error(
      `${command.join(" ")} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  return result;
};

/**
 * Write `config` and `files` into a throwaway directory, run `formatter`
 * over `targets` there, and return every file's contents afterwards.
 */
const formatFilesUsing = async (formatter, config, files, targets) => {
  const dir = await mkdtemp(join(tmpdir(), "magic-oxfmt-config-"));
  try {
    await Promise.all([
      writeFile(join(dir, ".oxfmtrc.json"), JSON.stringify(config)),
      ...Object.entries(files).map(([name, source]) =>
        writeFile(join(dir, name), source),
      ),
    ]);

    await spawnOrThrow([...formatter, ...targets], dir);

    return Object.fromEntries(
      await Promise.all(
        Object.keys(files).map(async (name) => [
          name,
          await readFile(join(dir, name), "utf8"),
        ]),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Format `source` with a variant and return the result. */
const format = async (variantName, fileName, source) => {
  const module = await import(join(packageRoot, "dist", "index.js"));
  const output = await formatFilesUsing(
    bunFmt,
    module[variantName],
    { [fileName]: source },
    [fileName],
  );
  return output[fileName];
};

describe.concurrent("house style", () => {
  it("wraps at 80 columns, not oxfmt's default 100", async () => {
    // 90 columns: fits inside oxfmt's default 100, but not inside our 80. If
    // printWidth were left unset this would come back untouched.
    const source =
      "const x = someFunction(argumentOne, argumentTwo, argumentThree, argumentFour, five);\n";
    expect(source.trim().length > 80 && source.trim().length < 100).toBe(true);

    const output = await format("base", "a.ts", source);

    expect(
      output.includes("\n  argumentOne,"),
      `expected a break at printWidth 80, got:\n${output}`,
    ).toBe(true);
  });

  it("uses double quotes and semicolons", async () => {
    const output = await format("base", "a.ts", "const x = 'hello'\n");

    expect(output.trim()).toBe('const x = "hello";');
  });

  it("uses trailing commas everywhere", async () => {
    const output = await format(
      "base",
      "a.ts",
      "const x = { alphaKey: 1, betaKey: 2, gammaKey: 3, deltaKey: 4, epsilonKey: 5, zetaKey: 6 };\n",
    );

    expect(output).toMatch(/,\n\}/);
  });
});

describe.concurrent("import sorting", () => {
  it("puts types first, then react, then expo, then third party, then relative", async () => {
    const output = await format(
      "expo",
      "a.tsx",
      [
        `import { local } from "./local";`,
        `import axios from "axios";`,
        `import { Stack } from "expo-router";`,
        `import type { Foo } from "./types";`,
        `import { View } from "react-native";`,
        `import fs from "node:fs";`,
        "",
      ].join("\n"),
    );

    const order = output
      .split("\n")
      .filter((line) => line.startsWith("import"))
      .map((line) => line.split('"')[1]);

    expect(order).toStrictEqual([
      "./types",
      "node:fs",
      "react-native",
      "expo-router",
      "axios",
      "./local",
    ]);
  });

  it("classifies ~/ @/ # aliases as internal, after third-party", async () => {
    // Regression: internalPattern takes literal PREFIXES, not perfectionist
    // globs. With globs ("@/**") nothing matches and every alias falls through
    // to value-external, landing next to "zod" instead of in its own group.
    const output = await format(
      "base",
      "a.ts",
      [
        `import { c } from "#charlie";`,
        `import { z } from "zod";`,
        `import { a } from "~/alpha";`,
        `import { b } from "@/bravo";`,
        "",
        "export const all = [z, a, b, c];",
        "",
      ].join("\n"),
    );

    const order = output
      .split("\n")
      .filter((line) => line.startsWith("import"))
      .map((line) => line.split('"')[1]);

    expect(order).toStrictEqual(["zod", "#charlie", "@/bravo", "~/alpha"]);
    // ...and in a separate group, not merged into the external block.
    expect(output).toMatch(/"zod";\n\n/);
  });

  it("does not move side-effect imports", async () => {
    const output = await format(
      "reactNative",
      "a.ts",
      [
        `import "react-native-gesture-handler";`,
        `import { z } from "zod";`,
        "",
      ].join("\n"),
    );

    expect(
      output.indexOf("react-native-gesture-handler") < output.indexOf("zod"),
      `side-effect import moved:\n${output}`,
    ).toBe(true);
  });
});

describe.concurrent("variants", () => {
  it("react-native ignores native build directories", async () => {
    const module = await import(join(packageRoot, "dist", "index.js"));

    expect(module.reactNative.ignorePatterns.includes("**/ios/**")).toBe(true);
    expect(module.reactNative.ignorePatterns.includes("**/android/**")).toBe(
      true,
    );
    expect(module.base.ignorePatterns.includes("**/ios/**")).toBe(false);
  });

  it("every variant leaves a generated CHANGELOG.md alone", async () => {
    const module = await import(join(packageRoot, "dist", "index.js"));

    // release-please and friends re-append entries in their own style on every
    // release. Formatting the file once means the format check fails on every
    // release PR from then on — a permanent, self-inflicted red CI.
    const generated = [
      "# Changelog\n",
      "## [1.2.0](https://example.test/compare/v1.1.0...v1.2.0) (2026-07-27)\n",
      "\n",
      "### Features\n",
      "\n",
      "* **api:** add the thing ([abc1234](https://example.test/commit/abc1234))\n",
    ].join("");

    for (const name of ["base", "react", "reactNative", "next", "expo"]) {
      expect(
        module[name].ignorePatterns.includes("**/CHANGELOG.md"),
        `${name} does not ignore CHANGELOG.md`,
      ).toBe(true);
    }

    const output = await formatFilesUsing(
      bunFmt,
      module.base,
      { "CHANGELOG.md": generated },
      ["."],
    );

    expect(output["CHANGELOG.md"], "the formatter rewrote CHANGELOG.md").toBe(
      generated,
    );
  });

  it("withoutIgnorePatterns lets a hand-written CHANGELOG.md be formatted", async () => {
    const module = await import(join(packageRoot, "dist", "index.js"));
    const config = module.withoutIgnorePatterns(module.base, [
      "**/CHANGELOG.md",
    ]);

    expect(config.ignorePatterns.includes("**/CHANGELOG.md")).toBe(false);
    expect(
      config.ignorePatterns.includes("**/node_modules/**"),
      "the rest of the ignore list must survive",
    ).toBe(true);
    expect(
      module.base.ignorePatterns.includes("**/CHANGELOG.md"),
      "the shared config must not be mutated",
    ).toBe(true);

    // The failure this fixes: with the ignore in place, naming the file
    // explicitly exits 2 ("Expected at least one target file"), so a release
    // script that formats its own changelog dies mid-release. A non-zero exit
    // throws here.
    const output = await formatFilesUsing(
      bunFmt,
      config,
      { "CHANGELOG.md": "# Changelog\n\n* an entry\n" },
      ["CHANGELOG.md"],
    );

    expect(
      output["CHANGELOG.md"],
      "the formatter should have reformatted the bullet",
    ).toBe("# Changelog\n\n- an entry\n");
  });

  it("withoutIgnorePatterns throws on a pattern that is not there", async () => {
    const module = await import(join(packageRoot, "dist", "index.js"));

    expect(
      () => module.withoutIgnorePatterns(module.base, ["CHANGELOG.md"]),
      "a near-miss pattern must not silently no-op",
    ).toThrow(/does not ignore/);
  });

  it("every variant keeps the house style", async () => {
    const module = await import(join(packageRoot, "dist", "index.js"));

    for (const name of ["base", "react", "reactNative", "next", "expo"]) {
      expect(module[name].printWidth, `${name} printWidth`).toBe(80);
      expect(module[name].singleQuote, `${name} singleQuote`).toBe(false);
      expect(module[name].semi, `${name} semi`).toBe(true);
      expect(module[name].trailingComma, `${name} trailingComma`).toBe("all");
    }
  });
});

describe.concurrent("magic-oxfmt-init", () => {
  const cliBin = join(packageRoot, "dist", "cli.js");

  /** Run the bin in a throwaway dir seeded with `files`. Never throws. */
  const run = async (files, args = []) => {
    const dir = await mkdtemp(join(tmpdir(), "magic-oxfmt-init-"));
    try {
      await Promise.all(
        Object.entries(files).map(([name, body]) =>
          writeFile(join(dir, name), body),
        ),
      );
      const result = await spawn([process.execPath, cliBin, ...args], dir);
      return { ...result, dir };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it("writes a snapshot in a clean directory", async () => {
    const { code, stdout } = await run({});

    expect(code).toBe(0);
    expect(stdout).toMatch(/wrote base config/);
  });

  // oxfmt accepts exactly one config file per directory. Two present is a hard
  // load error on every later run, so the bin must not create that state.
  for (const other of [
    "oxfmt.config.mts",
    "oxfmt.config.ts",
    ".oxfmtrc.jsonc",
  ]) {
    it(`refuses to write .oxfmtrc.json next to ${other}`, async () => {
      const { code, stderr } = await run({ [other]: "export default {};\n" });

      expect(code).toBe(1);
      expect(stderr).toMatch(/refusing to write/);
      expect(stderr).toMatch(new RegExp(other.replaceAll(".", String.raw`\.`)));
    });

    it(`--force does not bypass the ${other} conflict`, async () => {
      const { code, stderr } = await run({ [other]: "export default {};\n" }, [
        "base",
        "--force",
      ]);

      expect(code).toBe(1);
      expect(stderr).toMatch(/refusing to write/);
    });
  }

  it("--out lets the snapshot escape the conflict", async () => {
    const { code, stdout } = await run(
      { "oxfmt.config.mts": "export default {};\n" },
      ["base", "--out", "snapshot.json"],
    );

    expect(code).toBe(0);
    expect(stdout).toMatch(/wrote base config/);
  });

  it("still guards a plain overwrite, and --force still allows it", async () => {
    const [blocked, forced] = await Promise.all([
      run({ ".oxfmtrc.json": "{}\n" }),
      run({ ".oxfmtrc.json": "{}\n" }, ["base", "--force"]),
    ]);

    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toMatch(/already exists\. Pass --force/);

    expect(forced.code).toBe(0);
  });

  it("replaces a forced symlink without overwriting its target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "magic-oxfmt-init-"));
    try {
      const sentinel = join(dir, "sentinel.json");
      const output = join(dir, ".oxfmtrc.json");
      writeFileSync(sentinel, '{"keep":true}\n');
      symlinkSync(sentinel, output);

      const { stdout } = await spawnOrThrow(
        [process.execPath, cliBin, "base", "--force"],
        dir,
      );
      expect(stdout).toMatch(/wrote base config/);
      expect(readFileSync(sentinel, "utf8")).toBe('{"keep":true}\n');
      expect(JSON.parse(readFileSync(output, "utf8")).$schema).toBe(
        "./node_modules/oxfmt/configuration_schema.json",
      );
      expect(lstatSync(output).isSymbolicLink()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Everything above formats with `bun fmt`. The package is published as an
 * *oxfmt* config, so this runs the real oxfmt binary from node_modules exactly
 * once, over files that exercise the house style, the custom import groups and
 * the ignore list, and then holds `bun fmt` to byte-identical output.
 */
describe("oxfmt compatibility", () => {
  it("loads the built config under the real oxfmt binary, and bun fmt agrees with it", async () => {
    const module = await import(join(packageRoot, "dist", "index.js"));

    const changelog = "# Changelog\n\n* an entry\n";
    const files = {
      "style.ts":
        "const x = someFunction(argumentOne, argumentTwo, argumentThree, argumentFour, 'five')\n",
      "imports.tsx": [
        `import { local } from "./local";`,
        `import axios from "axios";`,
        `import { Stack } from "expo-router";`,
        `import type { Foo } from "./types";`,
        `import { a } from "~/alpha";`,
        `import { View } from "react-native";`,
        `import fs from "node:fs";`,
        "",
        "export const all = [local, axios, Stack, a, View, fs] as Foo[];",
        "",
      ].join("\n"),
      "CHANGELOG.md": changelog,
    };

    const [fromOxfmt, fromBun] = await Promise.all([
      formatFilesUsing(oxfmt(), module.expo, files, ["."]),
      formatFilesUsing(bunFmt, module.expo, files, ["."]),
    ]);

    expect(fromOxfmt["style.ts"]).toBe(
      [
        "const x = someFunction(",
        "  argumentOne,",
        "  argumentTwo,",
        "  argumentThree,",
        "  argumentFour,",
        '  "five",',
        ");",
        "",
      ].join("\n"),
    );
    expect(
      fromOxfmt["imports.tsx"]
        .split("\n")
        .filter((line) => line.startsWith("import"))
        .map((line) => line.split('"')[1]),
    ).toStrictEqual([
      "./types",
      "node:fs",
      "react-native",
      "expo-router",
      "axios",
      "~/alpha",
      "./local",
    ]);
    expect(fromOxfmt["CHANGELOG.md"], "oxfmt rewrote CHANGELOG.md").toBe(
      changelog,
    );

    expect(fromBun).toStrictEqual(fromOxfmt);
  });
});
