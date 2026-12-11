/**
 * The defaults are the product. If someone quietly turns exception autocapture
 * off, or drops the serverless flush timings, the wave of repos that copied the
 * README keeps building and stops reporting — which is the failure mode nobody
 * notices for a month.
 */
import { describe, expect, it } from "bun:test";

import { buildExpoOptions } from "../dist/expo/options.js";
import { buildNodeOptions } from "../dist/node/options.js";
import { buildWebOptions, WEB_DEFAULTS_DATE } from "../dist/web/options.js";

describe("buildWebOptions", () => {
  it("turns exception autocapture on in code, not in project settings", () => {
    expect(buildWebOptions({}, "").capture_exceptions).toBe(true);
  });

  it("pins the dated defaults bundle", () => {
    expect(buildWebOptions({}, "").defaults).toBe(WEB_DEFAULTS_DATE);
    expect(WEB_DEFAULTS_DATE).toBe("2026-05-30");
  });

  it("falls back to US cloud when no host is resolved", () => {
    expect(buildWebOptions({}, "").api_host).toBe("https://us.i.posthog.com");
    expect(buildWebOptions({}, "https://eu.i.posthog.com").api_host).toBe(
      "https://eu.i.posthog.com",
    );
  });

  it("leaves session recording to the project setting unless told otherwise", () => {
    expect("disable_session_recording" in buildWebOptions({}, "")).toBe(false);
    expect(
      buildWebOptions({ sessionReplay: false }, "").disable_session_recording,
    ).toBe(true);
    expect(
      "disable_session_recording" in
        buildWebOptions({ sessionReplay: true }, ""),
    ).toBe(false);
  });

  it("lets posthogOptions win over every default", () => {
    const options = buildWebOptions(
      { posthogOptions: { capture_exceptions: false, autocapture: false } },
      "",
    );
    expect(options.capture_exceptions).toBe(false);
    expect(options.autocapture).toBe(false);
  });
});

describe("buildNodeOptions", () => {
  it("batches for a worker", () => {
    const options = buildNodeOptions({}, "", "worker");
    expect(options.flushAt).toBe(20);
    expect(options.flushInterval).toBe(10_000);
  });

  it("sends immediately for serverless, where a batch never leaves", () => {
    const options = buildNodeOptions({}, "", "serverless");
    expect(options.flushAt).toBe(1);
    expect(options.flushInterval).toBe(0);
  });

  it("lets an explicit runtime beat the entry point's default", () => {
    expect(
      buildNodeOptions({ runtime: "serverless" }, "", "worker").flushAt,
    ).toBe(1);
  });

  it("turns server exception autocapture on", () => {
    expect(buildNodeOptions({}, "").enableExceptionAutocapture).toBe(true);
    expect(
      buildNodeOptions({ autocaptureExceptions: false }, "")
        .enableExceptionAutocapture,
    ).toBe(false);
  });

  it("sets a request timeout so a hung ingest cannot hold a handler open", () => {
    expect(buildNodeOptions({}, "").requestTimeout).toBe(10_000);
  });
});

describe("buildExpoOptions", () => {
  it("captures uncaught exceptions, rejections and native crashes", () => {
    const { autocapture } = buildExpoOptions({}, "").errorTracking;
    expect(autocapture.uncaughtExceptions).toBe(true);
    expect(autocapture.unhandledRejections).toBe(true);
    expect(autocapture.nativeCrashes).toBe(true);
  });

  it("defaults console capture off, because we ship an error boundary", () => {
    // PostHog's docs: a boundary plus console capture reports render errors
    // twice, because React logs caught errors to the console itself.
    expect(
      buildExpoOptions({}, "").errorTracking.autocapture.console,
    ).toStrictEqual([]);
  });

  it("lets a product without a boundary opt console capture back in", () => {
    const options = buildExpoOptions(
      { errorTracking: { console: ["error", "warn"] } },
      "",
    );
    expect(options.errorTracking.autocapture.console).toStrictEqual([
      "error",
      "warn",
    ]);
  });

  it("leaves mobile session replay off", () => {
    expect(buildExpoOptions({}, "").enableSessionReplay).toBe(false);
    expect(
      buildExpoOptions({ sessionReplay: true }, "").enableSessionReplay,
    ).toBe(true);
  });

  it("defaults to US cloud", () => {
    expect(buildExpoOptions({}, "").host).toBe("https://us.i.posthog.com");
  });
});
