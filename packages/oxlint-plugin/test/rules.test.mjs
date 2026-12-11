import { describe, expect, it } from "bun:test";

import { countFor, lint } from "./helpers.mjs";

describe.concurrent("magic/prefer-early-return", () => {
  const rules = {
    "magic/prefer-early-return": ["error", { maximumStatements: 0 }],
  };

  it("reports a function whose whole body is a lone if", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const handle = (ok: boolean) => {
  if (ok) {
    doA();
    doB();
  }
};
`,
      },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(1);
  });

  it("leaves a guard-clause function alone", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const handle = (ok: boolean) => {
  if (!ok) return;
  doA();
};
`,
      },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(0);
  });

  it("leaves an if/else alone — there is nothing to invert into", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const handle = (ok: boolean) => {
  if (ok) {
    doA();
  } else {
    doB();
  }
};
`,
      },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(0);
  });

  it("honours maximumStatements", async () => {
    const files = {
      "a.ts": `export const handle = (ok: boolean) => {
  if (ok) {
    doA();
  }
};
`,
    };

    const strict = await lint({
      files,
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 0 }],
      },
    });
    const lenient = await lint({
      files,
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 1 }],
      },
    });

    expect(countFor(strict, "prefer-early-return")).toBe(1);
    expect(countFor(lenient, "prefer-early-return")).toBe(0);
  });

  // Under `createOnce` the closure runs once for the whole run, so options read
  // outside `before()` get frozen at whatever the first file saw. Two files in
  // one run with different options is the only shape that catches that.
  it("re-reads options per file when an override changes them", async () => {
    const body = `export const handle = (ok: boolean) => {
  if (ok) {
    doA();
  }
};
`;

    const diagnostics = await lint({
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 0 }],
      },
      overrides: [
        {
          files: ["lenient/**"],
          rules: {
            "magic/prefer-early-return": ["error", { maximumStatements: 1 }],
          },
        },
      ],
      files: { "strict/a.ts": body, "lenient/b.ts": body },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(1);
    expect(diagnostics[0].file).toMatch(/strict/);
  });

  // The upstream rule counts a braceless consequent only when it is an
  // `ExpressionStatement`. That carve-out matters: `if (done) return;` as a
  // whole function body already *is* the early return the rule asks for, and
  // reporting it would be advice to invert a guard clause into itself.
  it("reports a braceless expression consequent at maximumStatements 0", async () => {
    const diagnostics = await lint({
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 0 }],
      },
      files: {
        "a.ts": `export const handle = (ok: boolean) => {
  if (ok) doA();
};
`,
      },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(1);
  });

  it("leaves a braceless return/throw/continue body alone", async () => {
    const diagnostics = await lint({
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 0 }],
      },
      files: {
        "a.ts": `export const handle = (ok: boolean) => {
  if (ok) return;
};
export const guard = (bad: boolean) => {
  if (bad) throw new Error("nope");
};
`,
      },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(0);
  });

  it("does not report a braceless consequent once the budget is non-zero", async () => {
    const diagnostics = await lint({
      rules: {
        "magic/prefer-early-return": ["error", { maximumStatements: 1 }],
      },
      files: {
        "a.ts": `export const handle = (ok: boolean) => {
  if (ok) doA();
};
`,
      },
    });

    expect(countFor(diagnostics, "prefer-early-return")).toBe(0);
  });
});

describe.concurrent("magic/no-barrel-file", () => {
  const rules = { "magic/no-barrel-file": "error" };

  it("reports a wildcard re-export in src/index.ts", async () => {
    const diagnostics = await lint({
      rules,
      files: { "src/index.ts": `export * from "./thing";\n` },
    });

    expect(countFor(diagnostics, "no-barrel-file")).toBe(1);
  });

  it("allows named re-exports", async () => {
    const diagnostics = await lint({
      rules,
      files: { "src/index.ts": `export { named } from "./thing";\n` },
    });

    expect(countFor(diagnostics, "no-barrel-file")).toBe(0);
  });

  it("ignores non-entry-point files by default", async () => {
    const diagnostics = await lint({
      rules,
      files: { "src/helpers.ts": `export * from "./thing";\n` },
    });

    expect(countFor(diagnostics, "no-barrel-file")).toBe(0);
  });

  it("honours the allow list", async () => {
    const diagnostics = await lint({
      files: { "src/index.ts": `export * from "./thing";\n` },
      rules: {
        "magic/no-barrel-file": ["error", { allow: ["src/index.ts"] }],
      },
    });

    expect(countFor(diagnostics, "no-barrel-file")).toBe(0);
  });

  it("ignores type-only wildcard re-exports — they are erased at runtime", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/index.ts": `export type * from "./types";\nexport * from "./thing";\n`,
      },
    });

    expect(countFor(diagnostics, "no-barrel-file")).toBe(1);
  });
});

describe.concurrent("magic/no-module-mocks", () => {
  const rules = { "magic/no-module-mocks": "error" };

  it("reports vi.mock and jest.mock in test files", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.test.ts": `vi.mock("./thing");\njest.mock("./other");\n`,
      },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(2);
  });

  it("ignores non-test files", async () => {
    const diagnostics = await lint({
      rules,
      files: { "a.ts": `vi.mock("./thing");\n` },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(0);
  });

  it("uses the conditional message when the mock is inside an if", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.test.ts": `if (flag) {\n  vi.mock("./thing");\n}\n`,
      },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(1);
    expect(diagnostics[0].message).toMatch(/hoisted/);
  });

  it("honours a narrowed objects list", async () => {
    const diagnostics = await lint({
      files: { "a.test.ts": `vi.mock("./a");\njest.mock("./b");\n` },
      rules: { "magic/no-module-mocks": ["error", { objects: ["vi"] }] },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(1);
  });

  it("reports the whole default method family, not just mock", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.test.ts": `vi.doMock("./a");\nvi.mocked(thing);\nvi.hoisted(() => ({}));\njest.requireMock("./b");\n`,
      },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(4);
  });

  it("reports optional-chained calls (vi?.mock)", async () => {
    const diagnostics = await lint({
      rules,
      files: { "a.test.ts": `vi?.mock("./thing");\n` },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(1);
  });

  it("applies to __tests__/ files with no .test infix (Jest's default layout)", async () => {
    const diagnostics = await lint({
      rules,
      files: { "__tests__/thing.ts": `vi.mock("./thing");\n` },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(1);
  });

  it("leaves vi.spyOn and vi.fn alone — instance mocking is the alternative", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.test.ts": `vi.spyOn(api, "fetchUser");\nconst cb = vi.fn();\n`,
      },
    });

    expect(countFor(diagnostics, "no-module-mocks")).toBe(0);
  });
});

describe.concurrent("magic/prefer-suspense-query", () => {
  const rules = { "magic/prefer-suspense-query": "error" };

  it("reports useQuery on a configured root", async () => {
    const diagnostics = await lint({
      rules,
      files: { "a.ts": `export const x = () => api.things.list.useQuery();\n` },
    });

    expect(countFor(diagnostics, "prefer-suspense-query")).toBe(1);
  });

  it("ignores useQuery on an unrelated object", async () => {
    const diagnostics = await lint({
      rules,
      files: { "a.ts": `export const x = () => somethingElse.useQuery();\n` },
    });

    expect(countFor(diagnostics, "prefer-suspense-query")).toBe(0);
  });

  it("ignores useSuspenseQuery", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const x = () => api.things.list.useSuspenseQuery();\n`,
      },
    });

    expect(countFor(diagnostics, "prefer-suspense-query")).toBe(0);
  });

  it("honours configurable roots", async () => {
    const diagnostics = await lint({
      files: { "a.ts": `export const x = () => backend.things.useQuery();\n` },
      rules: {
        "magic/prefer-suspense-query": ["error", { roots: ["backend"] }],
      },
    });

    expect(countFor(diagnostics, "prefer-suspense-query")).toBe(1);
  });

  it("reports optional-chained call sites (api?.things.useQuery())", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const x = () => api?.things.useQuery();\nexport const y = () => api.things.useQuery?.();\n`,
      },
    });

    expect(countFor(diagnostics, "prefer-suspense-query")).toBe(2);
  });

  it("ignores useMutation — only the configured hooks are steered", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const x = () => api.things.create.useMutation();\n`,
      },
    });

    expect(countFor(diagnostics, "prefer-suspense-query")).toBe(0);
  });
});

describe.concurrent("magic/no-ancestor-directory-import", () => {
  const rules = { "magic/no-ancestor-directory-import": "error" };

  it("reports the ancestor spellings that route through an index", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/feature/nested/a.ts": `import { a } from "..";
import { b } from "../";
import { c } from "../..";
import { d } from "../index";
import { e } from "../../index.ts";
export const use = [a, b, c, d, e];
`,
      },
    });

    expect(countFor(diagnostics, "no-ancestor-directory-import")).toBe(5);
  });

  it("reports the own-directory index too", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/a.ts": `import { a } from ".";
import { b } from "./index";
export const use = [a, b];
`,
      },
    });

    expect(countFor(diagnostics, "no-ancestor-directory-import")).toBe(2);
  });

  it("leaves sibling and descendant imports alone", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/feature/a.ts": `import { a } from "./thing";
import { b } from "../other/thing";
import { c } from "../other/index";
import { d } from "./nested/deep/thing";
export const use = [a, b, c, d];
`,
      },
    });

    expect(countFor(diagnostics, "no-ancestor-directory-import")).toBe(0);
  });

  it("leaves bare and aliased specifiers alone", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/a.ts": `import { a } from "react";
import { b } from "@scope/pkg";
import { c } from "node:path";
export const use = [a, b, c];
`,
      },
    });

    expect(countFor(diagnostics, "no-ancestor-directory-import")).toBe(0);
  });

  // `index.module.css` has basename `index.module`, not `index` — the naive
  // "starts with index" check would swallow every CSS-module import.
  it("does not treat index.module.css as an index file", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/feature/a.ts": `import styles from "../index.module.css";
export const use = styles;
`,
      },
    });

    expect(countFor(diagnostics, "no-ancestor-directory-import")).toBe(0);
  });

  it("covers re-export forms, which the original rule missed", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "src/feature/a.ts": `export * from "..";
export { thing } from ".";
export const own = 1;
`,
      },
    });

    expect(countFor(diagnostics, "no-ancestor-directory-import")).toBe(2);
  });
});

describe.concurrent("magic/react-require-autocomplete", () => {
  const rules = { "magic/react-require-autocomplete": "error" };

  it("reports an autofillable input with no autoComplete", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = () => <input type="text" />;
export const B = () => <input type="password" />;
export const C = () => <input />;
`,
      },
    });

    expect(countFor(diagnostics, "react-require-autocomplete")).toBe(3);
  });

  it("accepts either casing of the attribute", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = () => <input type="text" autoComplete="name" />;
export const B = () => <input type="text" autocomplete="off" />;
`,
      },
    });

    expect(countFor(diagnostics, "react-require-autocomplete")).toBe(0);
  });

  it("ignores input types the browser cannot autofill", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = () => <input type="checkbox" />;
export const B = () => <input type="submit" />;
export const C = () => <input type="file" />;
`,
      },
    });

    expect(countFor(diagnostics, "react-require-autocomplete")).toBe(0);
  });

  it("matches the type attribute case-insensitively, as HTML does", async () => {
    const diagnostics = await lint({
      rules,
      files: { "a.tsx": `export const A = () => <input type="TEXT" />;\n` },
    });

    expect(countFor(diagnostics, "react-require-autocomplete")).toBe(1);
  });

  // Both divergences from the upstream rule, and both exist to avoid reporting
  // on code where the answer is unknowable from syntax.
  it("skips spread attributes and computed types", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = (props) => <input type="text" {...props} />;
export const B = ({ kind }) => <input type={kind} />;
`,
      },
    });

    expect(countFor(diagnostics, "react-require-autocomplete")).toBe(0);
  });

  it("honours inputComponents", async () => {
    const diagnostics = await lint({
      files: {
        "a.tsx": `export const A = () => <TextField type="email" />;
export const B = () => <Other type="email" />;
`,
      },
      rules: {
        "magic/react-require-autocomplete": [
          "error",
          { inputComponents: ["TextField"] },
        ],
      },
    });

    expect(countFor(diagnostics, "react-require-autocomplete")).toBe(1);
  });
});

describe.concurrent("magic/react-hooks-strict-return", () => {
  const rules = { "magic/react-hooks-strict-return": "error" };

  it("reports a hook returning more than two tuple values", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const useThing = () => {
  return [1, 2, 3];
};
export function useOther() {
  return [1, 2, 3, 4];
}
`,
      },
    });

    expect(countFor(diagnostics, "react-hooks-strict-return")).toBe(2);
  });

  it("allows a two-value tuple and an object of any size", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const useThing = () => {
  return [1, 2];
};
export const useOther = () => {
  return { a: 1, b: 2, c: 3, d: 4 };
};
`,
      },
    });

    expect(countFor(diagnostics, "react-hooks-strict-return")).toBe(0);
  });

  it("ignores plain functions that are not hooks", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const buildTriple = () => {
  return [1, 2, 3];
};
export const user = () => {
  return [1, 2, 3];
};
`,
      },
    });

    expect(countFor(diagnostics, "react-hooks-strict-return")).toBe(0);
  });

  // The innermost function owns the return, so a big tuple built inside a
  // callback is the callback's business, not the hook's.
  it("attributes a return to the nearest enclosing function", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.ts": `export const useThing = () => {
  const rows = [1, 2].map(() => {
    return [1, 2, 3];
  });
  return rows;
};
`,
      },
    });

    expect(countFor(diagnostics, "react-hooks-strict-return")).toBe(0);
  });

  it("honours maximumReturnValues", async () => {
    const files = {
      "a.ts": `export const useThing = () => {
  return [1, 2, 3];
};
`,
    };

    const strict = await lint({
      files,
      rules: {
        "magic/react-hooks-strict-return": [
          "error",
          { maximumReturnValues: 2 },
        ],
      },
    });
    const lenient = await lint({
      files,
      rules: {
        "magic/react-hooks-strict-return": [
          "error",
          { maximumReturnValues: 3 },
        ],
      },
    });

    expect(countFor(strict, "react-hooks-strict-return")).toBe(1);
    expect(countFor(lenient, "react-hooks-strict-return")).toBe(0);
  });
});

describe.concurrent("magic/no-manual-classname", () => {
  const rules = { "magic/no-manual-classname": "error" };

  // The screenshot this rule was written for: a Record of class strings whose
  // leading spaces hold the concatenation together.
  it("reports the side-class Record map interpolated into a template literal", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `type Side = "left" | "right";
const SIDE_CLASS: Record<Side, string> = {
  left: " ws-x-left",
  right: " ws-x-right",
};
export const Handle = ({ side }: { side: Side }) => (
  <div className={\`ws-base\${SIDE_CLASS[side]}\`} />
);
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].message).toMatch(/hand-rolled variant table/);
    expect(diagnostics[0].message).toMatch(/cva/);
  });

  it("finds the lookup table even when it is declared after the JSX", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const Handle = ({ side }: { side: "left" | "right" }) => (
  <div className={\`ws-base\${SIDE_CLASS[side]}\`} />
);
const SIDE_CLASS = { left: " ws-x-left", right: " ws-x-right" };
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].message).toMatch(/hand-rolled variant table/);
  });

  // marginalia.tsx as it is actually written: the table is spliced together in
  // a `const`, one line above the JSX, so the variant message has to survive
  // the hop through the variable.
  it("keeps the cva/tv message when the splice happens in a const", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `type Side = "left" | "right" | "inline";
const SIDE_CLASS: Record<Side, string> = {
  left: " ws-marginalia-left",
  right: " ws-marginalia-right",
  inline: "",
};
export const Marginalia = ({ side }: { side: Side }) => {
  const className = \`ws-marginalia\${SIDE_CLASS[side]}\`;
  return <span className={className} />;
};
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].message).toMatch(/`SIDE_CLASS`/);
    expect(diagnostics[0].message).toMatch(/cva/);
  });

  it("reports the three inline shapes: template, concat, ternary", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ x }: { x: string }) => <div className={\`p-2 \${x}\`} />;
export const B = ({ x }: { x: string }) => <div className={"p-2 " + x} />;
export const C = ({ on }: { on: boolean }) => <div className={on ? "p-2" : "p-4"} />;
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(3);
  });

  it("reports `&&` but leaves `||` and `??` alone — those read as a default", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ on }: { on: boolean }) => <div className={on && "p-2"} />;
export const B = ({ own }: { own?: string }) => <div className={own || "p-2"} />;
export const C = ({ own }: { own?: string }) => <div className={own ?? "p-2"} />;
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].message).toMatch(/`&&`/);
  });

  it("follows a same-file const into the attribute", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ on }: { on: boolean }) => {
  const cls = \`base \${on ? "on" : "off"}\`;
  return <div className={cls} />;
};
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].message).toMatch(/`cls` is assembled by hand/);
  });

  // Everything the rule steers people towards has to survive it.
  it("leaves cn/clsx/cva/tv calls, plain literals and static templates alone", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `declare const cn: (...parts: unknown[]) => string;
declare const button: (opts: unknown) => string;
export const A = ({ on }: { on: boolean }) => <div className={cn("base", on && "on")} />;
export const B = ({ on }: { on: boolean }) => <div className={cn("base", on ? "on" : "off")} />;
export const C = ({ size }: { size: "sm" | "lg" }) => <div className={button({ size })} />;
export const D = () => <div className="p-2 text-sm" />;
export const E = () => <div className={\`p-2 text-sm\`} />;
export const F = ({ className }: { className: string }) => <div className={className} />;
export const G = ({ styles }: { styles: { root: string } }) => <div className={styles.root} />;
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(0);
  });

  it("only looks at the configured attributes", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ x }: { x: string }) => <img title={\`t \${x}\`} alt={"a" + x} />;
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(0);
  });

  it("honours the attributes option (NativeWind's extra class props)", async () => {
    const files = {
      "a.tsx": `export const A = ({ x }: { x: string }) => (
  <ScrollView contentContainerClassName={\`p-2 \${x}\`} />
);
`,
    };

    const byDefault = await lint({ files, rules });
    const configured = await lint({
      files,
      rules: {
        "magic/no-manual-classname": [
          "error",
          { attributes: ["className", "contentContainerClassName"] },
        ],
      },
    });

    expect(countFor(byDefault, "no-manual-classname")).toBe(0);
    expect(countFor(configured, "no-manual-classname")).toBe(1);
  });

  it("names the repo's own composer in the diagnostic", async () => {
    const diagnostics = await lint({
      files: {
        "a.tsx": `export const A = ({ x }: { x: string }) => <div className={"p-2 " + x} />;\n`,
      },
      rules: {
        "magic/no-manual-classname": ["error", { composers: ["tw", "clsx"] }],
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].message).toMatch(/`tw\(\.\.\.\)`/);
  });

  // The two documented limits of the taint check, asserted so they stay limits
  // rather than quietly becoming false positives.
  // The collision that matters in practice: `marginalia.tsx` names its const
  // `className`, and any sibling component with a `className` prop binds the
  // same name. Name matching cannot tell them apart, so it stops.
  it("gives up when a prop binds the same name as the hand-built const", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ on }: { on: boolean }) => {
  const className = \`base \${on}\`;
  return <div className={className} />;
};
export const B = ({ className }: { className: string }) => <div className={className} />;
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(0);
  });

  it("does not follow `let`, and gives up on a name declared twice", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ on }: { on: boolean }) => {
  let cls = "base";
  cls = \`base \${on}\`;
  return <div className={cls} />;
};
export const B = ({ on }: { on: boolean }) => {
  const shared = \`base \${on}\`;
  return <span className={shared} />;
};
export const C = () => {
  const shared = "base";
  return <span className={shared} />;
};
`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(0);
  });

  it("also covers the `class` attribute, for NativeWind and non-React JSX", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "a.tsx": `export const A = ({ x }: { x: string }) => <div class={\`p-2 \${x}\`} />;\n`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
  });

  // Reporting happens in `after()`, so per-file state has to be reset in
  // `before()` — under `createOnce` the closure is shared by the whole run.
  it("does not leak collected state between files in one run", async () => {
    const diagnostics = await lint({
      rules,
      files: {
        "first.tsx": `export const A = ({ on }: { on: boolean }) => {
  const cls = \`base \${on}\`;
  return <div className={cls} />;
};
`,
        "second.tsx": `export const B = ({ cls }: { cls: string }) => <div className={cls} />;\n`,
      },
    });

    expect(countFor(diagnostics, "no-manual-classname")).toBe(1);
    expect(diagnostics[0].file).toMatch(/first\.tsx/);
  });
});
