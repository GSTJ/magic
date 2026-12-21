import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { changelogFor } from "./release-changelog.mjs";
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

test("release tags point at the commit that records their exact notes", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/self-release.yml", import.meta.url),
    "utf8",
  );
  const write = workflow.indexOf("node scripts/release-changelog.mjs");
  const commit = workflow.indexOf(
    'git commit -m "chore(release): $TAG [skip ci] [skip release]"',
  );
  const push = workflow.indexOf('git push origin "HEAD:refs/heads/main"');
  const tag = workflow.indexOf('git tag -a "$TAG"');
  assert.ok(write > 0 && write < commit && commit < push && push < tag);
  assert.ok(
    workflow.includes(
      'gh release create "$TAG" --title "$TAG" --notes "$NOTES"',
    ),
  );
});
