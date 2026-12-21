import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const changelogFor = (changelog, tag, notes) => {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error("tag must be a full release version");
  }
  if (!notes.trim()) throw new Error("release notes must not be empty");
  if (changelog.split("\n").includes(`## ${tag}`)) return changelog;
  const firstEntry = changelog.search(/^## /m);
  const index = firstEntry === -1 ? changelog.length : firstEntry;
  return `${changelog.slice(0, index).trimEnd()}\n\n## ${tag}\n\n${notes.trim()}\n\n${changelog.slice(index)}`;
};

if (process.argv[1] === import.meta.filename) {
  const path = join(import.meta.dirname, "..", "CHANGELOG.md");
  writeFileSync(
    path,
    changelogFor(
      readFileSync(path, "utf8"),
      process.env.TAG ?? "",
      process.env.NOTES ?? "",
    ),
  );
}
