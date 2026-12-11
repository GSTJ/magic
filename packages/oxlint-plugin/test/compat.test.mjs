import { describe, expect, it } from "bun:test";

import { lint, lintWithOxlint } from "./helpers.mjs";

/**
 * `rules.test.mjs` drives every rule through `bun lint`, because that is what
 * this repo lints with and it starts several times faster. The package is
 * still published as an *oxlint* plugin, so this file runs the real oxlint
 * binary from node_modules exactly once, over a fixture built from the cases
 * that only the `createOnce` lifecycle can get wrong:
 *
 *   - options that change between two files of one run (an `overrides` entry),
 *   - per-file state collected in visitors and reported in `after()`,
 *   - filename-scoped rules (`src/index.ts`, `*.test.ts`).
 *
 * It then holds `bun lint` to the same diagnostics, so the fast harness cannot
 * quietly drift from the tool the plugin is named for.
 */
const earlyReturnBody = `export const handle = (ok: boolean) => {
  if (ok) {
    doA();
  }
};
`;

const fixture = {
  rules: {
    "magic/prefer-early-return": ["error", { maximumStatements: 0 }],
    "magic/no-manual-classname": "error",
    "magic/no-barrel-file": "error",
    "magic/no-module-mocks": "error",
  },
  overrides: [
    {
      files: ["lenient/**"],
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 1 }],
      },
    },
  ],
  files: {
    "strict/a.ts": earlyReturnBody,
    "lenient/b.ts": earlyReturnBody,
    "first.tsx": `export const A = ({ on }: { on: boolean }) => {
  const cls = \`base \${on}\`;
  return <div className={cls} />;
};
`,
    "second.tsx": `export const B = ({ cls }: { cls: string }) => <div className={cls} />;\n`,
    "src/index.ts": `export * from "./thing";\n`,
    "a.test.ts": `vi.mock("./thing");\n`,
  },
};

const byFileThenRule = (left, right) =>
  `${left.file} ${left.ruleId}`.localeCompare(`${right.file} ${right.ruleId}`);

const magicOnly = (diagnostics) =>
  diagnostics
    .filter((diagnostic) => diagnostic.ruleId.startsWith("magic("))
    .sort(byFileThenRule);

describe("oxlint compatibility", () => {
  it("loads the built plugin under the real oxlint binary, and bun lint agrees with it", async () => {
    const [fromOxlint, fromBun] = await Promise.all([
      lintWithOxlint(fixture),
      lint(fixture),
    ]);

    const oxlintDiagnostics = magicOnly(fromOxlint);

    expect(
      oxlintDiagnostics.map(({ file, ruleId }) => `${file} ${ruleId}`),
    ).toStrictEqual([
      "a.test.ts magic(no-module-mocks)",
      "first.tsx magic(no-manual-classname)",
      "src/index.ts magic(no-barrel-file)",
      "strict/a.ts magic(prefer-early-return)",
    ]);

    // Same rule, same file, same line, same message: not merely the same count.
    expect(magicOnly(fromBun)).toStrictEqual(oxlintDiagnostics);
  });
});
