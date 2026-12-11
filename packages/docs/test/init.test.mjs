import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const packageRoot = join(import.meta.dirname, "..");
const cli = join(packageRoot, "dist", "cli.js");
const sourceTheme = readFileSync(join(packageRoot, "theme.css"));

const run = (cwd, args = []) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
  });

describe("magic-docs-init", () => {
  it("materializes an idempotent theme and GitHub Pages marker", () => {
    const directory = mkdtempSync(join(tmpdir(), "magic-docs-init-"));
    try {
      const first = run(directory, [
        "--out",
        "src/app/magic-docs.css",
        "--public-dir",
        "static",
      ]);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toMatch(/created .*magic-docs\.css/);
      expect(first.stdout).toMatch(/created .*\.nojekyll/);
      expect(
        readFileSync(join(directory, "src/app/magic-docs.css")),
      ).toStrictEqual(sourceTheme);
      expect(readFileSync(join(directory, "static/.nojekyll"), "utf8")).toBe(
        "",
      );

      const second = run(directory, [
        "--out",
        "src/app/magic-docs.css",
        "--public-dir",
        "static",
      ]);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toMatch(/unchanged .*magic-docs\.css/);
      expect(second.stdout).toMatch(/unchanged .*\.nojekyll/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a local customization unless --force is explicit", () => {
    const directory = mkdtempSync(join(tmpdir(), "magic-docs-init-"));
    try {
      const path = join(directory, "magic-docs.css");
      writeFileSync(path, "/* local */\n");

      const refused = run(directory);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/already exists and differs/);
      expect(readFileSync(path, "utf8")).toBe("/* local */\n");

      const replaced = run(directory, ["--force", "--no-pages-marker"]);
      expect(replaced.status, replaced.stderr).toBe(0);
      expect(replaced.stdout).toMatch(/replaced/);
      expect(readFileSync(path)).toStrictEqual(sourceTheme);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("replaces a forced symlink without overwriting its target", () => {
    const directory = mkdtempSync(join(tmpdir(), "magic-docs-init-"));
    try {
      const sentinel = join(directory, "sentinel.css");
      const path = join(directory, "magic-docs.css");
      writeFileSync(sentinel, "/* keep */\n");
      symlinkSync(sentinel, path);

      const replaced = run(directory, ["--force", "--no-pages-marker"]);
      expect(replaced.status, replaced.stderr).toBe(0);
      expect(readFileSync(sentinel, "utf8")).toBe("/* keep */\n");
      expect(readFileSync(path)).toStrictEqual(sourceTheme);
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects unknown arguments", () => {
    const directory = mkdtempSync(join(tmpdir(), "magic-docs-init-"));
    try {
      const result = run(directory, ["--wat"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/unknown argument --wat/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
