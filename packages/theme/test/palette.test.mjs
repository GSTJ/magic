import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { toWarp } from "../lib/formats.mjs";
import { project } from "../lib/project.mjs";

const root = join(import.meta.dirname, "..");
const theme = JSON.parse(
  readFileSync(
    join(root, "vscode", "themes", "magic-theme-color-theme.json"),
    "utf8",
  ),
);

describe("magic-theme", () => {
  it("projects Magic Theme from the vscode theme", () => {
    const p = project(theme);
    expect(p.name).toBe("Magic Theme");
    expect(p.slug).toBe("magic-theme");
    expect(p.ansi.length).toBe(16);
  });

  it("renders warp with the theme name", () => {
    expect(toWarp(theme)).toMatch(/^name: Magic Theme/m);
  });
});
