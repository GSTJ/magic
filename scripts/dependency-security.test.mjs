import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const codemods = createRequire(
  require.resolve("../packages/codemods/package.json"),
);
const morph = createRequire(codemods.resolve("ts-morph"));
const common = createRequire(morph.resolve("@ts-morph/common"));
const video = createRequire(require.resolve("../packages/video/package.json"));
const cli = createRequire(video.resolve("@remotion/cli"));
const renderer = createRequire(cli.resolve("@remotion/renderer"));
const bundler = createRequire(cli.resolve("@remotion/bundler"));
const plugin = createRequire(bundler.resolve("terser-webpack-plugin"));

test("ts-morph preserves glob selection and bounds long wildcard compilation", () => {
  const { Project } = codemods("ts-morph");
  const project = new Project({ useInMemoryFileSystem: true });
  for (const path of [
    "/src/a.ts",
    "/src/b.tsx",
    "/src/a.test.ts",
    "/src/nested/c.ts",
  ]) {
    project.createSourceFile(path, "export {};");
  }
  assert.deepEqual(
    project
      .getSourceFiles(["/src/**/*.{ts,tsx}", "!**/*.test.ts"])
      .map((file) => file.getFilePath())
      .sort(),
    ["/src/a.ts", "/src/b.tsx", "/src/nested/c.ts"],
  );
  const probe = spawnSync(
    process.execPath,
    [
      "-e",
      `const {Minimatch}=require(${JSON.stringify(common.resolve("minimatch"))}); new Minimatch(Array(32000).fill("*").join("/"));`,
    ],
    { timeout: 3000 },
  );
  assert.equal(probe.status, 0, String(probe.error ?? probe.stderr));
});

test("Remotion sockets exchange data and bound automatic pong writes", async () => {
  // Bun answers a bare `ws` specifier with its built-in implementation, which
  // is not the package the override pins. Remotion's renderer runs the copy on
  // disk, so that is the file under test: resolve its manifest and load its
  // entry by path.
  const manifestPath = renderer.resolve("ws/package.json");
  const WebSocket = require(
    join(dirname(manifestPath), require(manifestPath).main),
  );
  const wss = new WebSocket.Server({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => {
    wss.once("listening", resolve);
  });
  const connection = new Promise((resolve) => {
    wss.once("connection", resolve);
  });
  const client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
  const peer = await connection;
  await new Promise((resolve) => {
    client.once("open", resolve);
  });
  try {
    const message = new Promise((resolve) => {
      client.once("message", resolve);
    });
    peer.send("ordinary render traffic");
    const received = await message;
    assert.equal(received.toString(), "ordinary render traffic");
    assert.equal(peer._maxPendingAutoPongs, 60);
    for (let index = 0; index < 61; index++)
      peer._receiver.emit("ping", Buffer.alloc(125));
    assert.notEqual(peer.readyState, WebSocket.OPEN);
    assert.equal(peer._pendingAutoPongs, 60);
  } finally {
    peer.terminate();
    client.terminate();
    await new Promise((resolve) => {
      wss.close(resolve);
    });
  }
});

test("Remotion minifier excludes source content when requested", async () => {
  const { minify } = plugin("terser");
  const input = {
    version: 3,
    sources: ["original.js"],
    names: [],
    mappings: "AAAA",
    sourcesContent: ["const privateToken = 'private-source';"],
  };
  const result = await minify(
    { "input.js": "console.log(1);" },
    { sourceMap: { content: input, includeSources: false } },
  );
  assert.equal(JSON.parse(result.map).sourcesContent, undefined);
  assert.ok(result.code.includes("console.log"));
});

// GHSA-3924-r96c-gp9w: own prototype keys must not poison later cached matches.
test("minimatch cache ignores an own __proto__ option", () => {
  const { minimatch, Minimatch } = common("minimatch");
  const pattern = "magic-own-proto-dec2";
  const file = pattern.toUpperCase();
  const options = JSON.parse('{"__proto__":{"nocase":true}}');
  assert.equal(new Minimatch(pattern, options).match(file), false);
  assert.equal(minimatch(file, pattern, options), false);
  assert.equal(minimatch(file, pattern), false);
  assert.equal(minimatch(file, pattern, {}), false);
});

// GHSA-rfgr-cjwv-66j6 affects both majors used by the media toolchain.
test("Remotion and Babel bound hostile ranges and preserve normal semver checks", () => {
  const babel = createRequire(bundler.resolve("@babel/core"));
  for (const consumer of [cli, babel]) {
    const semver = consumer("semver");
    assert.equal(semver.satisfies("1.2.3", "^1.0.0"), true);
    assert.equal(semver.satisfies("2.0.0", "^1.0.0"), false);
    const probe = spawnSync(
      "node",
      [
        "-e",
        `const s=require(${JSON.stringify(consumer.resolve("semver"))}); s.validRange("=".repeat(64000)); s.validRange("v".repeat(64000));`,
      ],
      { timeout: 3000 },
    );
    assert.equal(probe.status, 0, String(probe.error ?? probe.stderr));
  }
});
