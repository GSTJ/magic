/**
 * The single most important behaviour in this package: a product cloned without
 * a `.env` boots, works, and says nothing.
 *
 * Every one of these entry points is loaded with no `*_POSTHOG_KEY` set. If any
 * of them ever throws, or writes to the console, a wave of repos will start
 * failing in dev at once.
 */
import { describe, expect, it } from "bun:test";

import {
  createNoopClient,
  disabledClient,
  resolveConfig,
} from "../dist/index.js";
import { getServerClient } from "../dist/next/index.js";
import { getNodeClient, initNode } from "../dist/node/index.js";
import { getWebClient, initWebAnalytics } from "../dist/web/index.js";

/** Runs `run()` with every console method recording instead of printing. */
const withSilencedConsole = async (run) => {
  const methods = ["log", "info", "warn", "error", "debug", "trace"];
  const original = {};
  const written = [];
  for (const method of methods) {
    original[method] = console[method];
    console[method] = (...args) => written.push([method, ...args]);
  }
  try {
    await run();
  } finally {
    for (const method of methods) console[method] = original[method];
  }
  return written;
};

/** Everything on the client surface, called once, with nothing configured. */
const exerciseEverything = async (client) => {
  client.capture("thing_happened", { a: 1 });
  client.captureError(new Error("boom"), { screen: "home" });
  client.captureError("a thrown string");
  client.identify("user-1", { plan: "pro" });
  client.register({ environment: "test" });
  client.reset();
  await client.flush();
  await client.shutdown();
};

describe("no key present", () => {
  it("gives every entry point a disabled client and never throws", async () => {
    const clients = [
      ["web", initWebAnalytics()],
      ["web singleton", getWebClient()],
      ["node", initNode()],
      ["node singleton", getNodeClient()],
      ["next server", getServerClient()],
    ];

    for (const [name, client] of clients) {
      expect(client.enabled, `${name} should be disabled`).toBe(false);
      expect(client.disabledReason, name).toBe("missing-key");
    }

    await Promise.all(clients.map(([, client]) => exerciseEverything(client)));
  });

  it("writes nothing to the console", async () => {
    const written = await withSilencedConsole(async () => {
      await exerciseEverything(initNode());
      await exerciseEverything(initWebAnalytics());
      await exerciseEverything(getServerClient());
    });

    expect(
      written,
      `expected silence, got:\n${written.map((entry) => entry.join(" ")).join("\n")}`,
    ).toStrictEqual([]);
  });

  it("tells you why, but only if you asked, via onDisabled", () => {
    const reasons = [];
    const client = disabledClient("explicitly-disabled", {
      onDisabled: (reason) => reasons.push(reason),
    });

    expect(reasons).toStrictEqual(["explicitly-disabled"]);
    expect(client.enabled).toBe(false);
    expect(client.disabledReason).toBe("explicitly-disabled");

    // And with no callback, nothing happens at all.
    expect(() => disabledClient("missing-key", {})).not.toThrow();
  });

  it("createNoopClient reports the reason it was given", () => {
    expect(createNoopClient("missing-key").disabledReason).toBe("missing-key");
  });
});

describe("resolveConfig", () => {
  it("prefers an explicit key over the environment", () => {
    expect(
      resolveConfig({ key: "phc_explicit" }, "phc_env", undefined),
    ).toStrictEqual({
      ok: true,
      key: "phc_explicit",
      host: "https://us.i.posthog.com",
    });
  });

  it("falls back to the environment, and trims it", () => {
    expect(
      resolveConfig({}, "  phc_env  ", "https://eu.i.posthog.com"),
    ).toStrictEqual({
      ok: true,
      key: "phc_env",
      host: "https://eu.i.posthog.com",
    });
  });

  it("treats a blank string as no key at all", () => {
    expect(resolveConfig({ key: "   " }, "", undefined)).toStrictEqual({
      ok: false,
      reason: "missing-key",
    });
  });

  it("honours enabled: false even with a key", () => {
    expect(
      resolveConfig({ key: "phc_x", enabled: false }, undefined, undefined),
    ).toStrictEqual({ ok: false, reason: "explicitly-disabled" });
  });
});
