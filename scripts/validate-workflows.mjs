/**
 * Guard the two ways the CI half of this repo breaks consumers silently.
 *
 * 1. Refs. Every third-party action under `.github/` uses an immutable commit
 *    SHA. Repo-owned actions use `$/`, which resolves them from the same
 *    repository and commit as the running workflow. Docs keep the moving major
 *    tag because that is the release channel consumers opted into.
 *
 * 2. Local action paths inside reusable workflows. `uses: ./.github/actions/x`
 *    in a `workflow_call` file resolves against the *caller's* checkout and
 *    silently looks for the action in the consumer's repo. Reusable workflows
 *    use `uses: $/.github/actions/x`, which stays with this repository even
 *    when the workflow is called from somewhere else.
 *
 * Plus the install flag, because `pnpm install` or `bun install` without
 * `--frozen-lockfile` in a publishing path is how a lockfile drifts in CI and
 * nowhere else.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const repoRoot = join(import.meta.dirname, "..");

/**
 * The major tag consumers point at. Keep it aligned with the README snippets
 * and the release workflow's tag-move step.
 */
const MAJOR_TAG = "v1";

const SELF = "GSTJ/magic/";
const SELF_PREFIX = "$/";
const BRANCHY = new Set(["main", "master", "develop", "HEAD"]);
const TAG = /^v\d+(?:\.\d+){0,2}$/;
const SHA = /^[0-9a-f]{40}$/;
const USES = /^\s*(?:-\s+)?uses:\s*(?<ref>\S+)/;
const VERSION_COMMENT = /\s+#\s+v\d+(?:\.\d+){0,2}\s*$/;
const DOC_REF = /GSTJ\/magic\/[\w./-]+@([\w.-]+)/g;
const TURBO_CACHE_ACTION =
  "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0";
const TURBO_CACHE_PATH_OUTPUT = 'echo "turbo-cache-path=$(under .turbo)"';
const TURBO_CACHE_STEP_EXPECTED = [
  `uses: ${TURBO_CACHE_ACTION}`,
  `path: \${{ steps.resolve.outputs.turbo-cache-path }}`,
  `key: turbo-\${{ runner.os }}-\${{ runner.arch }}-\${{ github.repository_id }}-\${{ github.job }}-\${{ github.sha }}`,
];
const TURBO_CACHE_RESTORE_KEYS = [
  `turbo-\${{ runner.os }}-\${{ runner.arch }}-\${{ github.repository_id }}-\${{ github.job }}-`,
  `turbo-\${{ runner.os }}-\${{ runner.arch }}-\${{ github.repository_id }}-`,
];

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });

const exists = (path) => {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
};

const show = (file) => relative(repoRoot, file);

const namedStep = (text, name) => {
  const lines = text.split("\n");
  const starts = lines.flatMap((line, index) => {
    const match = /^(?<indent>\s*)-\s+name:\s*(?<name>.+?)\s*$/.exec(line);
    return match?.groups.name.endsWith(name)
      ? [{ index, indent: match.groups.indent.length }]
      : [];
  });
  const [start] = starts;
  if (!start) return { count: starts.length, indent: 0, lines: [] };

  const relativeEnd = lines
    .slice(start.index + 1)
    .findIndex(
      (line) =>
        /^\s*-\s+/.test(line) && /^\s*/.exec(line)[0].length === start.indent,
    );
  const end = relativeEnd === -1 ? lines.length : start.index + relativeEnd + 1;
  return {
    count: starts.length,
    indent: start.indent,
    lines: lines.slice(start.index, end),
  };
};

const mappingUnderStep = (step, name) => {
  const indent = " ".repeat(step.indent + 2);
  const starts = step.lines.flatMap((line, index) =>
    line === `${indent}${name}:` ? [index] : [],
  );
  const [start] = starts;
  if (start === undefined) return { count: starts.length, lines: [] };

  const relativeEnd = step.lines
    .slice(start + 1)
    .findIndex(
      (line) =>
        line.trim() !== "" && /^\s*/.exec(line)[0].length <= step.indent + 2,
    );
  const end = relativeEnd === -1 ? step.lines.length : start + relativeEnd + 1;
  return {
    count: starts.length,
    lines: step.lines.slice(start + 1, end),
  };
};

/** Everything wrong with one `uses:` value, as sentences. */
export const problemsWithUses = (value, { isReusable, raw = "" }) => {
  if (value.startsWith(SELF)) {
    const [path] = value.slice(SELF.length).split("@");
    return [
      `legacy self-reference "${value}" can drift from the running workflow. Use ${SELF_PREFIX}${path}.`,
    ];
  }

  if (value.startsWith(SELF_PREFIX)) {
    if (value.includes("@")) {
      return [`self-reference "${value}" must not include a ref.`];
    }

    const path = value.slice(SELF_PREFIX.length);
    const segments = path.split("/");
    if (segments.includes("..")) {
      return [`self-reference "${value}" must not traverse directories.`];
    }

    const [root, kind, ...rest] = segments;
    if (
      root !== ".github" ||
      !["actions", "workflows"].includes(kind) ||
      rest.length === 0 ||
      rest.some((segment) => segment === "" || segment === ".")
    ) {
      return [
        `self-reference "${value}" must name an action or workflow under $/.github/.`,
      ];
    }

    return [];
  }

  if (value.startsWith("./")) {
    if (isReusable) {
      return [
        `reusable workflows cannot use a workspace path: "${value}" would resolve inside the caller's repo. Use ${SELF_PREFIX}... instead.`,
      ];
    }
    return [];
  }

  if (!value.includes("@")) return [`"${value}" has no ref.`];

  const problems = [];
  const ref = value.split("@").at(-1);
  if (!SHA.test(ref)) {
    const kind = BRANCHY.has(ref) ? "branch" : "mutable tag";
    const owner = "third-party action";
    problems.push(
      `${owner} "${value}" uses a ${kind}; pin its full commit SHA.`,
    );
  } else if (!VERSION_COMMENT.test(raw)) {
    problems.push(
      `action "${value}" needs a readable version comment such as "# v1.2.3".`,
    );
  }
  return problems;
};

/**
 * An install that can rewrite the lockfile, for either package manager.
 *
 * The action's default input is the one place the command is a value rather
 * than a command line, and it carries the flag already. A comment (YAML's or
 * the shell's, they look the same here) is prose, not an install.
 */
export const problemsWithInstall = (raw) => {
  if (raw.trimStart().startsWith("#")) return [];
  if (raw.includes("--frozen-lockfile")) return [];

  return ["pnpm", "bun"]
    .filter(
      (manager) =>
        new RegExp(`\\b${manager} install\\b`).test(raw) &&
        !new RegExp(`default:\\s*${manager} install`).test(raw),
    )
    .map((manager) => `\`${manager} install\` without --frozen-lockfile.`);
};

/** Keep the Maestro report workspace independent of caller-controlled labels. */
export const problemsWithMaestroWorkspace = (text) => {
  const marker = "    - name: 🗂 Resolve the flow list";
  const start = text.indexOf(marker);
  if (start === -1) return ["run-maestro has no flow-resolution step."];

  const next = text.indexOf("\n    - name:", start + marker.length);
  const step = text.slice(start, next === -1 ? undefined : next);
  const problems = [];

  if (/\bIN_NAME\b/.test(step)) {
    problems.push(
      "run-maestro flow resolution exposes the caller-controlled name input to filesystem setup.",
    );
  }
  if (
    !/^\s*work="\$\(mktemp -d "\$\{RUNNER_TEMP:-\/tmp\}\/magic-maestro\.XXXXXX"\)"\s*$/m.test(
      step,
    )
  ) {
    problems.push(
      "run-maestro flow resolution must create its workspace with mktemp under RUNNER_TEMP.",
    );
  }
  const recursivelyRemoves = step.split("\n").some((line) => {
    const match = /^\s*rm\s+(?<args>.+)$/.exec(line);
    return (
      match &&
      /(?:^|\s)(?:-[a-z]*r[a-z]*|--recursive)(?=\s|$)/i.test(match.groups.args)
    );
  });
  if (recursivelyRemoves) {
    problems.push(
      "run-maestro flow resolution must not recursively remove paths.",
    );
  }

  return problems;
};

/** Keep Turbo's content-addressed local cache on the audited Actions backend. */
export const problemsWithTurboCache = (text) => {
  const problems = [];

  if (
    /(?:rharkor\/caching-for-turbo|dtinth\/setup-github-actions-caching-for-turbo)/.test(
      text,
    )
  ) {
    problems.push(
      "setup must not proxy Turbo through an unaudited cache-server action.",
    );
  }

  if (!text.includes(TURBO_CACHE_PATH_OUTPUT)) {
    problems.push(
      `setup is missing the Turbo cache contract: ${TURBO_CACHE_PATH_OUTPUT}`,
    );
  }

  const step = namedStep(text, "Turborepo cache");
  if (step.count !== 1) {
    problems.push("setup must contain exactly one named Turborepo cache step.");
  }

  const childIndent = " ".repeat(step.indent + 2);
  const inputIndent = " ".repeat(step.indent + 4);
  const [expectedUses, ...expectedInputs] = TURBO_CACHE_STEP_EXPECTED;
  if (!step.lines.includes(`${childIndent}${expectedUses}`)) {
    problems.push(`setup is missing the Turbo cache contract: ${expectedUses}`);
  }

  const inputs = mappingUnderStep(step, "with");
  if (inputs.count !== 1) {
    problems.push(
      "the Turborepo cache step must contain exactly one with block.",
    );
  }

  for (const expected of expectedInputs) {
    if (!inputs.lines.includes(`${inputIndent}${expected}`)) {
      problems.push(`setup is missing the Turbo cache contract: ${expected}`);
    }
  }

  const restoreLine = inputs.lines.indexOf(`${inputIndent}restore-keys: |`);
  const restoreKeys = [];
  if (restoreLine !== -1) {
    const parentIndent = /^\s*/.exec(inputs.lines[restoreLine])[0].length;
    for (const line of inputs.lines.slice(restoreLine + 1)) {
      if (line.trim() === "") break;
      const childIndent = /^\s*/.exec(line)[0].length;
      if (childIndent <= parentIndent) break;
      restoreKeys.push(line.trim());
    }
  }
  if (
    restoreKeys.length !== TURBO_CACHE_RESTORE_KEYS.length ||
    restoreKeys.some((key, index) => key !== TURBO_CACHE_RESTORE_KEYS[index])
  ) {
    problems.push(
      `setup must keep the ordered Turbo restore-key block: ${TURBO_CACHE_RESTORE_KEYS.join(
        ", ",
      )}`,
    );
  }

  return problems;
};

const githubDir = join(repoRoot, ".github");
const yamlFiles = walk(githubDir).filter(
  (file) => file.endsWith(".yml") || file.endsWith(".yaml"),
);

const failures = [];

for (const file of yamlFiles) {
  const text = readFileSync(file, "utf8");
  const isReusable = /^\s*workflow_call:/m.test(text);

  for (const [index, raw] of text.split("\n").entries()) {
    const line = index + 1;
    const match = USES.exec(raw);
    if (match) {
      failures.push(
        ...problemsWithUses(match.groups.ref, { isReusable, raw }).map(
          (problem) => `${show(file)}:${line}: ${problem}`,
        ),
      );
    }

    failures.push(
      ...problemsWithInstall(raw).map(
        (problem) => `${show(file)}:${line}: ${problem}`,
      ),
    );
  }
}

// Every composite action must have the file GitHub looks for. A directory under
// .github/actions without one is a broken `uses:` waiting to happen.
const actionsDir = join(githubDir, "actions");
const actionDirs = readdirSync(actionsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(actionsDir, entry.name));

for (const dir of actionDirs) {
  if (!exists(join(dir, "action.yml")))
    failures.push(`${show(dir)}: no action.yml`);
}

const maestroAction = join(actionsDir, "run-maestro", "action.yml");
if (exists(maestroAction)) {
  failures.push(
    ...problemsWithMaestroWorkspace(readFileSync(maestroAction, "utf8")).map(
      (problem) => `${show(maestroAction)}: ${problem}`,
    ),
  );
}

const setupAction = join(actionsDir, "setup", "action.yml");
if (exists(setupAction)) {
  failures.push(
    ...problemsWithTurboCache(readFileSync(setupAction, "utf8")).map(
      (problem) => `${show(setupAction)}: ${problem}`,
    ),
  );
}

// Docs are consumption instructions. A snippet on @main is a repo on @main.
const docs = [
  join(repoRoot, "README.md"),
  ...readdirSync(join(repoRoot, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(repoRoot, "packages", entry.name, "README.md"))
    .filter((file) => exists(file)),
];

for (const file of docs) {
  const lines = readFileSync(file, "utf8").split("\n");
  failures.push(
    ...lines.flatMap((raw, index) =>
      [...raw.matchAll(DOC_REF)]
        .filter(([, ref]) => !TAG.test(ref))
        .map(
          ([snippet]) =>
            `${show(file)}:${index + 1}: "${snippet}" tells consumers to reference a branch. Use @${MAJOR_TAG}.`,
        ),
    ),
  );
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.stderr.write(
    `\nvalidate-workflows: ${failures.length} problem(s).\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `validate-workflows: OK — ${yamlFiles.length} workflow/action files and ${docs.length} READMEs, ` +
    `third-party actions pinned by SHA, self-references on the running commit, and consumer docs on ${MAJOR_TAG}.\n`,
);
