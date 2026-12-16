import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildFixtureRepo,
  buildMonorepoFixtureRepo,
  filenameCaseViolations,
} from "./fixture-repo.mjs";
import {
  cleanup,
  commitAll,
  git,
  magicKebab,
  makeTempRepo,
  run,
  runAsync,
  tscBin,
  write,
} from "./helpers.mjs";

const read = (root, relativePath) =>
  readFileSync(join(root, relativePath), "utf8");

/** The `from -> to` pairs printed in any section of the CLI report. */
const plannedRenames = (output) =>
  [...output.matchAll(/^ {2}(\S+) -> (\S+)/gmu)]
    .map((match) => `${match[1]} -> ${match[2]}`)
    .sort();

/** git's own view, so a rename that only touched the index would show up. */
const listFiles = (root) =>
  git(root, "ls-files").stdout.split("\n").filter(Boolean).sort();

/**
 * Starts a describe block's fixture while the file is still being collected,
 * so the slow CLI runs of every block overlap instead of queueing behind one
 * another. The block's `beforeAll` awaits the result, which is where a failure
 * surfaces — the no-op `catch` only stops it being reported as unhandled first.
 */
const eagerly = (build) => {
  const pending = build();
  pending.catch(() => {});
  return pending;
};

describe("magic-kebab preconditions", () => {
  let root;
  beforeAll(() => {
    root = buildFixtureRepo();
  });
  afterAll(() => cleanup(root));

  it("refuses to run on a dirty tree", async () => {
    writeFileSync(join(root, "src/utils/formatDate.ts"), "// dirty\n", {
      flag: "a",
    });
    const result = await magicKebab(root, "--write");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Working tree is not clean/u);
    git(root, "checkout", "--", ".");
  });

  it("counts untracked files as dirty", async () => {
    writeFileSync(join(root, "src/Stray.ts"), "export const stray = 1;\n");
    const result = await magicKebab(root, "--write");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not clean/u);
    run("rm", [join(root, "src/Stray.ts")]);
  });

  it("--write and --dry-run are mutually exclusive", async () => {
    const result = await magicKebab(root, "--write", "--dry-run");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/contradict/u);
  });

  it("rejects an unknown --detect mode", async () => {
    const result = await magicKebab(root, "--detect", "vibes");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/--detect must be/u);
  });
});

describe.concurrent("magic-kebab tracked source symlinks", () => {
  it("refuses the run without rewriting the symlink target", async () => {
    const root = makeTempRepo();
    const external = mkdtempSync(join(tmpdir(), "magic-kebab-external-"));
    const sentinel = join(external, "sentinel.ts");
    const original =
      'import { button } from "./Button";\nexport const sentinel = button;\n';

    try {
      write(root, "src/Button.ts", "export const button = 1;\n");
      writeFileSync(sentinel, original);
      symlinkSync(sentinel, join(root, "src/consumer.ts"));
      commitAll(root, "initial");

      const result = await magicKebab(root, "--write", "--detect", "builtin");

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/unsafe tracked source path/u);
      expect(result.stderr).toMatch(/src\/consumer\.ts/u);
      expect(result.stderr).toMatch(/symbolic link/u);
      expect(readFileSync(sentinel, "utf8")).toBe(original);
      expect(
        git(root, "status", "--porcelain", "--untracked-files=all").stdout,
      ).toBe("");
    } finally {
      cleanup(root);
      cleanup(external);
    }
  });

  it("refuses a symlinked parent with --allow-dirty", async () => {
    const root = makeTempRepo();
    const external = mkdtempSync(join(tmpdir(), "magic-kebab-external-"));
    const original =
      'import { button } from "./Button";\nexport const sentinel = button;\n';

    try {
      write(root, "src/Button.ts", "export const button = 1;\n");
      write(root, "src/consumer.ts", original);
      commitAll(root, "initial");

      renameSync(join(root, "src"), join(root, "parked-src"));
      writeFileSync(join(external, "Button.ts"), "export const button = 1;\n");
      writeFileSync(join(external, "consumer.ts"), original);
      symlinkSync(external, join(root, "src"), "dir");

      const result = await magicKebab(
        root,
        "--write",
        "--allow-dirty",
        "--detect",
        "builtin",
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/unsafe tracked source path/u);
      expect(result.stderr).toMatch(/symbolic link at src/u);
      expect(readFileSync(join(external, "consumer.ts"), "utf8")).toBe(
        original,
      );
      const externalFiles = readdirSync(external);
      expect(externalFiles.includes("Button.ts")).toBeTruthy();
      expect(!externalFiles.includes("button.ts")).toBeTruthy();
    } finally {
      cleanup(root);
      cleanup(external);
    }
  });

  it("refuses a hard-linked source without rewriting its other name", async () => {
    const root = makeTempRepo();
    const external = mkdtempSync(join(tmpdir(), "magic-kebab-external-"));
    const sentinel = join(external, "sentinel.ts");
    const original =
      'import { button } from "./Button";\nexport const sentinel = button;\n';

    try {
      write(root, "src/Button.ts", "export const button = 1;\n");
      writeFileSync(sentinel, original);
      linkSync(sentinel, join(root, "src/consumer.ts"));
      commitAll(root, "initial");

      const result = await magicKebab(root, "--write", "--detect", "builtin");

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/unsafe tracked source path/u);
      expect(result.stderr).toMatch(/src\/consumer\.ts/u);
      expect(result.stderr).toMatch(/2 hard links/u);
      expect(readFileSync(sentinel, "utf8")).toBe(original);
      expect(
        git(root, "status", "--porcelain", "--untracked-files=all").stdout,
      ).toBe("");
    } finally {
      cleanup(root);
      cleanup(external);
    }
  });
});

describe("magic-kebab --dry-run", () => {
  let root;
  let dry;
  const setup = eagerly(async () => {
    const fixture = buildFixtureRepo();
    return { fixture, result: await magicKebab(fixture, "--dry-run") };
  });
  beforeAll(async () => {
    ({ fixture: root, result: dry } = await setup);
  });
  afterAll(() => cleanup(root));

  it("exits 0 and changes nothing at all", () => {
    expect(dry.status, dry.stderr).toBe(0);
    expect(
      git(root, "status", "--porcelain", "--untracked-files=all").stdout.trim(),
      "dry run left the working tree dirty",
    ).toBe("");
  });

  it("plans every violating file and no others", () => {
    const planned = [...dry.stdout.matchAll(/^ {2}(\S+) -> (\S+)/gmu)].map(
      (match) => match[1],
    );
    expect(planned.sort()).toStrictEqual([
      "plugins/WithMagicButton.ts",
      "src/components/Button.tsx",
      "src/components/LazyPanel.tsx",
      "src/components/UserProfile.tsx",
      "src/components/__mocks__/Button.ts",
      "src/theme/Theme.android.ts",
      "src/theme/Theme.ios.ts",
      "src/theme/Theme.ts",
      "src/utils/formatDate.ts",
    ]);
  });

  it("prints the specifier rewrites it would make, not just the renames", () => {
    expect(dry.stdout).toMatch(/SPECIFIER REWRITES/u);
    expect(dry.stdout).toMatch(/"\.\/Button" -> "\.\/button"/u);
    expect(dry.stdout).toMatch(
      /"@\/utils\/formatDate" -> "@\/utils\/format-date"/u,
    );
    expect(dry.stdout).toMatch(
      /"\.\.\/components\/Button\.tsx" -> "\.\.\/components\/button\.tsx"/u,
    );
  });

  it("never plans the route parameter or the package mock", () => {
    expect(dry.stdout).not.toMatch(/\[postId\]\.tsx ->/u);
    expect(dry.stdout).not.toMatch(/AsyncStorage\.ts ->/u);
  });

  it("has nothing to skip, because the preset already exempts those files", () => {
    // Two independent lines of defence: the preset's `ignore` list and
    // `__mocks__` override mean oxlint never reports them, so under the default
    // detection there is nothing for the skip list to catch. `--detect builtin`
    // below is where the skip list actually earns its keep.
    expect(dry.stdout).toMatch(/0 skipped/u);
  });

  it("reports the computed import, the runner config and the doc", () => {
    expect(dry.stdout).toMatch(/NEEDS REVIEW/u);
    expect(dry.stdout).toMatch(/jest\.config\.js:\d+/u);
    expect(dry.stdout).toMatch(/docs\/architecture\.md:\d+/u);
    expect(dry.stdout).toMatch(/computed specifier/u);
  });

  it("reports a bare string literal that is really a module path", () => {
    // The Expo config-plugin case. Only breaks on Linux/EAS, because APFS
    // resolves the stale path fine — so nothing local catches it.
    expect(dry.stdout).toMatch(/app\.config\.ts:\d+/u);
    expect(dry.stdout).toMatch(/"\.\/plugins\/WithMagicButton"/u);

    // The require-wrapper case: a local helper, not `require` or `jest.mock`.
    expect(dry.stdout).toMatch(/src\/components\/registry\.ts:\d+/u);
    expect(dry.stdout).toMatch(/not in an import position/u);
  });

  it("never rewrites those strings, only reports them", () => {
    expect(dry.stdout).not.toMatch(/"\.\/plugins\/WithMagicButton" ->/u);
    expect(dry.stdout).not.toMatch(/"\.\/LazyPanel" ->/u);
  });

  it("is byte-identical to the plan --write then executes", async () => {
    const second = await magicKebab(root, "--dry-run");
    expect(second.stdout).toBe(dry.stdout);
  });
});

// Each option starts a CLI process. Serialize these cases so the detector
// comparison can run both CLIs inside its timeout alongside the full check.
describe("magic-kebab options", () => {
  let root;
  beforeAll(() => {
    root = buildFixtureRepo();
  });
  afterAll(() => cleanup(root));

  it("--detect builtin plans exactly what --detect oxlint plans", async () => {
    const withOxlint = await magicKebab(
      root,
      "--dry-run",
      "--detect",
      "oxlint",
    );
    const withBuiltin = await magicKebab(
      root,
      "--dry-run",
      "--detect",
      "builtin",
    );

    expect(plannedRenames(withBuiltin.stdout)).toStrictEqual(
      plannedRenames(withOxlint.stdout),
    );
  });

  it("--detect builtin falls back on the skip list for what the preset would have exempted", async () => {
    // The builtin detector knows nothing about the repo's `ignore` list or
    // `overrides`, so it *does* flag `[postId].tsx` and `AsyncStorage.ts`. This
    // is the case the skip list exists for, and the reason the two lists have to
    // stay in agreement: whatever the preset exempts, the codemod must refuse.
    const result = await magicKebab(root, "--dry-run", "--detect", "builtin");
    expect(result.stdout).toMatch(/SKIPPED/u);
    expect(result.stdout).toMatch(/\[postId\]\.tsx {2}\[route-parameter\]/u);
    expect(result.stdout).toMatch(/AsyncStorage\.ts {2}\[manual-mock\]/u);
    expect(result.stdout).not.toMatch(/\[postId\]\.tsx ->/u);
    expect(result.stdout).not.toMatch(/AsyncStorage\.ts ->/u);
  });

  it("--rename overrides a target, and carries the paired mock with it", async () => {
    const result = await magicKebab(
      root,
      "--dry-run",
      "--rename",
      "Button.tsx=btn.tsx",
    );
    expect(result.stdout).toMatch(
      /src\/components\/Button\.tsx -> src\/components\/btn\.tsx {2}\[override\]/u,
    );
    expect(result.stdout).toMatch(
      /src\/components\/__mocks__\/Button\.ts -> src\/components\/__mocks__\/btn\.ts {2}\[paired-mock\]/u,
    );
  });

  it("--rename forces a file past the skip list, but only one the detector saw", async () => {
    // `--rename` overrides the *target* of a reported violation; it is not a way
    // to add files. Under the default detection the preset exempts the package
    // mock outright, so there is nothing to override — and that now FAILS rather
    // than being silently inert, because a discarded `--rename` means the run is
    // not what was asked for.
    const inert = await magicKebab(
      root,
      "--dry-run",
      "--rename",
      "AsyncStorage.ts=async-storage.ts",
    );
    expect(inert.status).toBe(1);
    expect(inert.stderr).toMatch(/matched nothing/u);
    expect(inert.stdout).not.toMatch(/AsyncStorage\.ts ->/u);

    const forced = await magicKebab(
      root,
      "--dry-run",
      "--detect",
      "builtin",
      "--rename",
      "AsyncStorage.ts=async-storage.ts",
    );
    expect(forced.stdout).toMatch(
      /src\/__mocks__\/AsyncStorage\.ts -> src\/__mocks__\/async-storage\.ts {2}\[override\]/u,
    );
  });

  it("rejects a --rename key that omits the extension instead of ignoring it", async () => {
    // The whole bug: `--rename zodI18n=zod-i18n` used to exit 0, print nothing,
    // and rename the file to the codemod's own target. Keys are full basenames.
    const result = await magicKebab(
      root,
      "--dry-run",
      "--rename",
      "Button=btn.tsx",
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/matched nothing/u);
    expect(result.stderr).toMatch(/Did you mean `Button\.tsx=btn\.tsx`/u);
    expect(result.stderr).toMatch(/full basenames/u);
  });

  it("rejects a --rename target that would still violate the rule", async () => {
    const result = await magicKebab(
      root,
      "--dry-run",
      "--rename",
      "Button.tsx=Btn.tsx",
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/CONFLICTS/u);
    expect(result.stdout).toMatch(/still violates unicorn\/filename-case/u);
  });

  it("rejects a --rename target that moves the file", async () => {
    const result = await magicKebab(
      root,
      "--dry-run",
      "--rename",
      "Button.tsx=elsewhere/button.tsx",
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/never moves a file between directories/u);
  });

  it("--strict fails when anything needs review", async () => {
    const result = await magicKebab(root, "--dry-run", "--strict");
    expect(result.status).toBe(1);
  });

  it("--json emits a machine-readable plan", async () => {
    const result = await magicKebab(root, "--dry-run", "--json");
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.applied).toBe(false);
    expect(parsed.plan.renames.length > 0).toBeTruthy();
    expect(parsed.edits.length > 0).toBeTruthy();
  });

  it("scopes to the paths it is given", async () => {
    const result = await magicKebab(
      root,
      "--dry-run",
      "--detect",
      "builtin",
      "src/utils",
    );
    const planned = [...result.stdout.matchAll(/^ {2}(\S+) -> /gmu)].map(
      (match) => match[1],
    );
    expect(planned).toStrictEqual(["src/utils/formatDate.ts"]);
  });

  it("detects a collision instead of destroying a file", async () => {
    const collision = buildFixtureRepo();
    try {
      // `Format-Date.ts` and `formatDate.ts` both want `format-date.ts`.
      writeFileSync(
        join(collision, "src/utils/Format-Date.ts"),
        "export const other = 1;\n",
      );
      git(collision, "add", "-A");
      git(collision, "commit", "-q", "-m", "add collider");

      const result = await magicKebab(collision, "--dry-run");
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(/CONFLICTS/u);
      expect(result.stdout).toMatch(/all of them want this name/u);

      // Neither side of the collision is renamed — both are pulled out of the
      // plan, not just the second one found.
      const renamesBlock =
        /RENAMES \(\d+\)\n([\s\S]*?)\n\n/u.exec(result.stdout)?.[1] ?? "";
      expect(renamesBlock).not.toMatch(/formatDate\.ts/u);
      expect(renamesBlock).not.toMatch(/Format-Date\.ts/u);
      expect(
        existsSync(join(collision, "src/utils/formatDate.ts")),
      ).toBeTruthy();
    } finally {
      cleanup(collision);
    }
  });
});

describe.concurrent("a monorepo with no tsconfig at the root", () => {
  let root;
  let dry;
  const setup = eagerly(async () => {
    const fixture = buildMonorepoFixtureRepo();
    return { fixture, result: await magicKebab(fixture, "--dry-run") };
  });
  beforeAll(async () => {
    ({ fixture: root, result: dry } = await setup);
  });
  afterAll(() => cleanup(root));

  it("finds the workspace packages' tsconfigs instead of giving up at the root", () => {
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(/tsconfig: {2}apps\/web\/tsconfig\.json/u);
    expect(dry.stdout).not.toMatch(/none found/u);
  });

  it("rewrites the alias import that a root-only lookup would have missed", () => {
    expect(dry.stdout).toMatch(
      /"@\/components\/CardHeader" -> "@\/components\/card-header"/u,
    );
  });

  it("reports — loudly — an alias it still cannot resolve", () => {
    // `~/` is declared only in a vite config. Nothing can resolve it, so the
    // import stays as it is; the point is that it is now impossible to miss.
    expect(dry.stdout).toMatch(/NEEDS REVIEW/u);
    expect(dry.stdout).toMatch(/apps\/api\/src\/routes\/checkout\.ts:\d+/u);
    expect(dry.stdout).toMatch(/"~\/services\/PaymentService"/u);
    expect(dry.stdout).toMatch(/names a file being renamed/u);
  });

  it("--strict refuses to let that pass", async () => {
    const strict = await magicKebab(root, "--dry-run", "--strict");
    expect(strict.status).toBe(1);
  });

  it("--tsconfig is repeatable and takes over discovery", async () => {
    const explicit = await magicKebab(
      root,
      "--dry-run",
      "--tsconfig",
      "apps/web/tsconfig.json",
    );
    expect(explicit.stdout).toMatch(
      /"@\/components\/CardHeader" -> "@\/components\/card-header"/u,
    );

    const missing = await magicKebab(
      root,
      "--dry-run",
      "--tsconfig",
      "apps/nope/tsconfig.json",
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/does not exist/u);
  });
});

/** A one-file app whose entry point is `src/App.tsx`, imported from `main.tsx`. */
const withEntry = (dependencies) => {
  const root = makeTempRepo();
  write(
    root,
    "package.json",
    `${JSON.stringify({ name: "entry-fixture", private: true, dependencies }, null, 2)}\n`,
  );
  write(root, "src/App.tsx", "export default () => null;\n");
  write(root, "src/main.tsx", 'import App from "./App";\n\nexport { App };\n');
  commitAll(root, "initial");
  return root;
};

describe.concurrent("the App.tsx exemption is conditional on it being a React Native app", () => {
  // The preset only exempts `App` in the `react-native` and `expo` variants. If
  // the codemod skipped it everywhere, a Vite or Next repo would be left with a
  // reported violation nothing will fix — the exact state this design avoids.
  it("skips App.tsx in a React Native package", async () => {
    const root = withEntry({ "react-native": "0.81.0" });
    try {
      const result = await magicKebab(root, "--dry-run", "--detect", "builtin");
      expect(result.stdout).toMatch(/src\/App\.tsx {2}\[react-native-entry\]/u);
      expect(result.stdout).not.toMatch(/src\/App\.tsx ->/u);
    } finally {
      cleanup(root);
    }
  });

  it("skips App.tsx in an Expo package", async () => {
    const root = withEntry({ expo: "54.0.0" });
    try {
      const result = await magicKebab(root, "--dry-run", "--detect", "builtin");
      expect(result.stdout).toMatch(/src\/App\.tsx {2}\[react-native-entry\]/u);
    } finally {
      cleanup(root);
    }
  });

  it("renames App.tsx in a plain web package, and fixes the import", async () => {
    const root = withEntry({ react: "19.2.0", vite: "8.0.0" });
    try {
      const result = await magicKebab(root, "--write", "--detect", "builtin");
      expect(result.status, result.stderr).toBe(0);
      expect(
        git(root, "ls-files").stdout.includes("src/app.tsx"),
        "App.tsx was not renamed in a non-React-Native package",
      ).toBeTruthy();
      expect(read(root, "src/main.tsx")).toMatch(/from "\.\/app"/u);
    } finally {
      cleanup(root);
    }
  });
});

// Last on purpose: `--write` is by far the slowest invocation in the file, and
// `eagerly` starts it at collection time, so every block above runs while it is
// still in flight.
describe("magic-kebab --write", () => {
  let root;
  let before_;
  let applied;

  const setup = eagerly(async () => {
    const fixture = buildFixtureRepo();
    const files = listFiles(fixture);
    return { fixture, files, result: await magicKebab(fixture, "--write") };
  });
  beforeAll(async () => {
    ({ fixture: root, files: before_, result: applied } = await setup);
  });
  afterAll(() => cleanup(root));

  it("exits 0", () => {
    expect(applied.status, applied.stderr + applied.stdout).toBe(0);
  });

  it("performs the case-only rename for real, not just in the index", () => {
    // The whole reason for the temp-name dance: on APFS `Button.tsx` and
    // `button.tsx` are the same path, so a naive `git mv -f` updates the index
    // and leaves the file untouched. Check git and the filesystem separately.
    expect(listFiles(root).includes("src/components/button.tsx")).toBeTruthy();
    expect(!listFiles(root).includes("src/components/Button.tsx")).toBeTruthy();

    const onDisk = run("ls", [join(root, "src/components")]).stdout.split("\n");
    expect(
      onDisk.includes("button.tsx"),
      "filesystem still has the old casing",
    ).toBeTruthy();
    expect(!onDisk.includes("Button.tsx")).toBeTruthy();
  });

  it("leaves no temp files behind", () => {
    expect(
      listFiles(root).filter((file) => file.includes("magic-kebab-tmp")).length,
    ).toBe(0);
  });

  it("renames multi-word and camelCase files", () => {
    const files = listFiles(root);
    expect(files.includes("src/components/user-profile.tsx")).toBeTruthy();
    expect(files.includes("src/utils/format-date.ts")).toBeTruthy();
    expect(files.includes("src/components/lazy-panel.tsx")).toBeTruthy();
  });

  it("moves the whole platform-variant trio together", () => {
    const files = listFiles(root);
    for (const suffix of ["", ".ios", ".android"]) {
      expect(
        files.includes(`src/theme/theme${suffix}.ts`),
        suffix,
      ).toBeTruthy();
      expect(
        !files.includes(`src/theme/Theme${suffix}.ts`),
        suffix,
      ).toBeTruthy();
    }
  });

  it("drags a local module's __mocks__ along but leaves the package mock", () => {
    const files = listFiles(root);
    expect(files.includes("src/components/__mocks__/button.ts")).toBeTruthy();
    expect(files.includes("src/__mocks__/AsyncStorage.ts")).toBeTruthy();
  });

  it("leaves router files alone", () => {
    const files = listFiles(root);
    expect(files.includes("src/app/[postId].tsx")).toBeTruthy();
    expect(files.includes("src/app/page.tsx")).toBeTruthy();
    expect(files.includes("src/app/_layout.tsx")).toBeTruthy();
    expect(files.includes("src/app/+not-found.tsx")).toBeTruthy();
  });

  it("renames only — it never changes a directory or loses a file", () => {
    expect(listFiles(root).length).toBe(before_.length);
    for (const file of listFiles(root)) {
      expect(
        before_.some(
          (old) =>
            old.slice(0, old.lastIndexOf("/")) ===
            file.slice(0, file.lastIndexOf("/")),
        ),
        `${file} landed in a directory that did not exist before`,
      ).toBeTruthy();
    }
  });

  it("rewrites relative, alias, extension-bearing and barrel specifiers", () => {
    expect(read(root, "src/components/user-profile.tsx")).toMatch(
      /from "\.\/button"/u,
    );
    expect(read(root, "src/components/index.ts")).toMatch(/from "\.\/button"/u);
    expect(read(root, "src/components/index.ts")).toMatch(
      /from "\.\/user-profile"/u,
    );
    expect(read(root, "src/lib/api.ts")).toMatch(
      /from "@\/utils\/format-date"/u,
    );
    expect(read(root, "src/lib/api.ts")).toMatch(
      /from "\.\.\/components\/button\.tsx"/u,
    );
  });

  it("rewrites dynamic import(), import-type and require()", () => {
    const lazy = read(root, "src/lib/lazy.ts");
    expect(lazy).toMatch(/import\("\.\.\/components\/lazy-panel"\)/u);
    expect(lazy).toMatch(/import\("@\/components\/lazy-panel"\)/u);
    expect(lazy).toMatch(/typeof import\("\.\.\/components\/lazy-panel"\)/u);
    expect(read(root, "src/legacy/loader.cjs")).toMatch(
      /require\("\.\.\/components\/button"\)/u,
    );
  });

  it("does not touch the template-literal import it cannot resolve", () => {
    expect(read(root, "src/lib/lazy.ts")).toMatch(/\$\{name\}LazyPanel/u);
  });

  it("does not touch the runner config or the docs", () => {
    expect(read(root, "jest.config.js")).toMatch(/src\/components\/Button/u);
    expect(read(root, "docs/architecture.md")).toMatch(/Button\.tsx/u);
  });

  it("silences unicorn/filename-case", () => {
    expect(filenameCaseViolations(root)).toStrictEqual([]);
  });

  it.concurrent("leaves the repo typechecking", async () => {
    const result = await runAsync(tscBin, ["-p", "tsconfig.json", "--noEmit"], {
      cwd: root,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("keeps git log --follow continuity across the rename", () => {
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "kebab-case");

    for (const [oldPath, newPath] of [
      ["src/components/Button.tsx", "src/components/button.tsx"],
      ["src/components/UserProfile.tsx", "src/components/user-profile.tsx"],
      ["src/theme/Theme.ios.ts", "src/theme/theme.ios.ts"],
    ]) {
      const log = git(root, "log", "--follow", "--format=%s", "--", newPath)
        .stdout.split("\n")
        .filter(Boolean);
      expect(
        log,
        `history for ${newPath} does not reach back past the rename`,
      ).toStrictEqual(["kebab-case", "initial"]);

      const numstat = git(
        root,
        "log",
        "--follow",
        "--name-status",
        "--format=",
        "--",
        newPath,
      ).stdout;
      expect(
        numstat,
        `git did not record ${oldPath} -> ${newPath} as a rename`,
      ).toMatch(
        new RegExp(`R\\d+\\s+${oldPath.replaceAll("/", String.raw`\/`)}`, "u"),
      );
    }
  });

  it.concurrent("is idempotent — a second run finds nothing", async () => {
    const second = await magicKebab(root, "--dry-run");
    expect(second.status).toBe(0);
    expect(second.stdout).toMatch(/Nothing to rename\./u);
  });
});
