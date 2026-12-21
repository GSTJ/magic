import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { changelogFor, withPreviousReleases } from "./release-changelog.mjs";
import { notesFor } from "./release-plan.mjs";

test("release notes precede older entries and preserve the introduction", () => {
  assert.equal(
    changelogFor(
      "# Changelog\n\nPer-package versions.\n\n## v1.0.0\n\nOld notes.\n",
      "v1.0.1",
      "- fix: keep releases aligned",
    ),
    "# Changelog\n\nPer-package versions.\n\n## v1.0.1\n\n- fix: keep releases aligned\n\n## v1.0.0\n\nOld notes.\n",
  );
});

test("a repeated release leaves the changelog unchanged", () => {
  const first = changelogFor("# Changelog\n", "v1.0.0", "- initial release");
  assert.equal(changelogFor(first, "v1.0.0", "- initial release"), first);
});

test("conventional breaking notes survive unchanged", () => {
  const notes = notesFor([
    "feat!: replace the config\n\nBREAKING CHANGE: rename lint to check",
  ]);
  const result = changelogFor("# Changelog\n", "v2.0.0", notes);
  assert.ok(result.includes(notes));
  assert.ok(result.includes("## BREAKING CHANGES"));
});

test("invalid release metadata cannot overwrite the changelog", () => {
  assert.throws(() => changelogFor("# Changelog\n", "main", "- notes"));
  assert.throws(() => changelogFor("# Changelog\n", "v1.0.0", " "));
});

test("previous tag releases survive while current source descriptions take precedence", () => {
  const current = "# Changelog\n\n## v1.0.0\n\nEdited description.\n";
  const previous =
    "# Changelog\n\n## v1.0.2\n\n- fix: second\n\n## v1.0.1\n\n## BREAKING CHANGES\n\n- rename config\n\n- feat!: first\n\n## v1.0.0\n\nOriginal description.\n";
  const merged = withPreviousReleases(current, previous);
  assert.ok(merged.includes("## v1.0.2\n\n- fix: second"));
  assert.ok(
    merged.includes(
      "## v1.0.1\n\n## BREAKING CHANGES\n\n- rename config\n\n- feat!: first",
    ),
  );
  assert.ok(merged.includes("Edited description."));
  assert.ok(!merged.includes("Original description."));
  assert.equal(withPreviousReleases(merged, previous), merged);
});

test("release integration commits only generated docs and pushes only tags", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/self-release.yml", import.meta.url),
    "utf8",
  );
  const write = workflow.indexOf("node scripts/release-changelog.mjs");
  const commit = workflow.indexOf(
    'git commit -m "chore(release): $TAG [skip ci] [skip release]"',
  );
  const tag = workflow.indexOf('git tag -a "$TAG"');
  assert.ok(write > 0 && write < commit && commit < tag);
  assert.ok(workflow.includes("git add CHANGELOG.md"));
  assert.deepEqual(
    workflow.match(/^\s*git add .+$/gm).map((line) => line.trim()),
    ["git add CHANGELOG.md"],
  );
  assert.deepEqual(
    workflow.match(/^\s*git push .+$/gm).map((line) => line.trim()),
    [
      'git push origin "refs/tags/$TAG"',
      'git push -f origin "refs/tags/$MAJOR"',
    ],
  );
  assert.ok(
    workflow.includes(
      'gh release create "$TAG" --title "$TAG" --notes "$NOTES"',
    ),
  );
});

test("tag-only release changes only CHANGELOG and leaves the protected source ref untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "magic-release-fixture-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    mkdirSync(join(root, "scripts"));
    copyFileSync(
      new URL("./release-changelog.mjs", import.meta.url),
      join(root, "scripts/release-changelog.mjs"),
    );
    writeFileSync(
      join(root, "CHANGELOG.md"),
      "# Changelog\n\n## v1.0.0\n\n- initial\n",
    );
    writeFileSync(join(root, "action.yml"), "name: checked source\n");
    git("init", "--initial-branch=main");
    git("config", "user.name", "Release test");
    git("config", "user.email", "release-test@example.com");
    git("add", ".");
    git("commit", "-m", "feat: initial source");
    git("tag", "v1.0.0");
    const source = git("rev-parse", "HEAD");
    const notes = notesFor([
      "fix!: replace config\n\nBREAKING CHANGE: rename config",
    ]);
    execFileSync(process.execPath, ["scripts/release-changelog.mjs"], {
      cwd: root,
      env: { ...process.env, BASE: "v1.0.0", TAG: "v2.0.0", NOTES: notes },
    });
    assert.equal(git("diff", "--name-only"), "CHANGELOG.md");
    git("checkout", "--detach");
    git("add", "CHANGELOG.md");
    git("commit", "-m", "chore(release): v2.0.0");
    git("tag", "v2.0.0");
    assert.equal(git("rev-parse", "main"), source);
    assert.equal(git("diff", "--name-only", "main", "v2.0.0"), "CHANGELOG.md");
    assert.equal(
      git("show", "main:action.yml"),
      git("show", "v2.0.0:action.yml"),
    );
    assert.ok(git("show", "v2.0.0:CHANGELOG.md").includes(notes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
