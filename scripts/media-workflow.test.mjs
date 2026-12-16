import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const workflow = Bun.YAML.parse(read(".github/workflows/render-media.yml"));
const caller = Bun.YAML.parse(read(".github/workflows/media.yml"));
const inputs = workflow.on.workflow_call.inputs;
const setup = workflow.jobs["render-and-publish"].steps.find(
  (step) => step.uses === "$/.github/actions/setup",
);

test("the media caller installs the manager named by its package manifest", () => {
  const manager = JSON.parse(read("package.json")).packageManager.split("@")[0];
  const selected =
    caller.jobs.media.with["package-manager"] ??
    inputs["package-manager"].default;
  assert.equal(selected, manager);
  assert.equal(setup.with["package-manager"], "${{ inputs.package-manager }}");
  assert.equal(setup.with["bun-version"], "${{ inputs.bun-version }}");
  assert.equal(caller.jobs.media.with["bun-version"], "canary");
  assert.ok(caller.jobs.media.with["render-command"].startsWith(`${manager} `));
});

test("existing pnpm callers retain their setup and render defaults", () => {
  assert.equal(inputs["package-manager"].default, "pnpm");
  assert.equal(
    inputs["render-command"].default,
    "pnpm --filter magic-video run render:all",
  );
});

test("Cloudflare commands run with the Node tooling installed for either manager", () => {
  const steps = workflow.jobs["render-and-publish"].steps;
  for (const name of ["🔑 Check Cloudflare credentials", "☁️ Upload to R2"]) {
    const command = steps.find((step) => step.name === name).run;
    assert.match(
      command,
      /npm exec --yes --package="wrangler@\$WRANGLER_VERSION" -- wrangler r2/,
    );
    assert.doesNotMatch(command, /pnpm dlx/);
  }
});
