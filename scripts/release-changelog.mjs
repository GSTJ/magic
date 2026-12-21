import { execFileSync } from "node:child_process";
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

export const withPreviousReleases = (current, previous) => {
  const sections = [...previous.matchAll(/^## (v\d+\.\d+\.\d+)\n/gm)];
  for (const section of sections.reverse()) {
    const start = section.index + section[0].length;
    const nextHeading = previous
      .slice(start)
      .search(/^## (?!BREAKING CHANGES\b)/m);
    const end = nextHeading === -1 ? previous.length : start + nextHeading;
    current = changelogFor(current, section[1], previous.slice(start, end));
  }
  return current;
};

if (process.argv[1] === import.meta.filename) {
  const root = join(import.meta.dirname, "..");
  const path = join(root, "CHANGELOG.md");
  let changelog = readFileSync(path, "utf8");
  const base = process.env.BASE ?? "";
  if (!/^v\d+\.\d+\.\d+$/.test(base)) {
    throw new Error("base must be a full release version");
  }
  const previous = execFileSync("git", ["show", `${base}:CHANGELOG.md`], {
    cwd: root,
    encoding: "utf8",
  });
  changelog = withPreviousReleases(changelog, previous);
  writeFileSync(
    path,
    changelogFor(changelog, process.env.TAG ?? "", process.env.NOTES ?? ""),
  );
}
