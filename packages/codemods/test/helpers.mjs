import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const packageRoot = join(import.meta.dirname, "..");
export const repoRoot = join(packageRoot, "..", "..");
export const cliPath = join(packageRoot, "dist", "cli.js");
export const oxlintBin = join(repoRoot, "node_modules", ".bin", "oxlint");
export const tscBin = join(repoRoot, "node_modules", ".bin", "tsc");

export const run = (command, args, options = {}) => {
  try {
    return {
      status: 0,
      stdout: execFileSync(command, args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        ...options,
      }),
      stderr: "",
    };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? String(error),
    };
  }
};

/**
 * `run`, without blocking the event loop — so independent CLI invocations can
 * overlap under `test.concurrent`. Resolves to the same shape `run` returns
 * and, like it, never rejects.
 */
export const runAsync = (command, args, options = {}) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ status: 0, stdout, stderr: "" });
          return;
        }
        const exited = typeof error.code === "number";
        resolve({
          status: exited ? error.code : 1,
          stdout: stdout ?? "",
          stderr: exited ? stderr : stderr || String(error),
        });
      },
    );
  });

export const git = (cwd, ...args) => run("git", ["-C", cwd, ...args]);

export const makeTempRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), "magic-kebab-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "codemod@example.test");
  git(dir, "config", "user.name", "Codemod Test");
  git(dir, "config", "core.ignorecase", "true");
  return dir;
};

export const write = (root, relativePath, content) => {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
};

export const commitAll = (root, message) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
};

export const cleanup = (dir) => rmSync(dir, { recursive: true, force: true });

/**
 * The shipped CLI, on the runtime it ships for. `dist/cli.js` carries a
 * `#!/usr/bin/env node` shebang and the package declares `engines.node`, so the
 * suite spawns `node` by name rather than `process.execPath` — which is bun when
 * the suite itself runs under `bun test`.
 */
export const magicKebab = (root, ...args) =>
  runAsync("node", [cliPath, "--root", root, ...args], { cwd: root });
