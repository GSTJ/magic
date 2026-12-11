import { describe, expect, it } from "bun:test";

import {
  buildErrorProperties,
  describeValue,
  flattenContext,
  mergeContext,
  normalizeError,
} from "../dist/index.js";

describe("normalizeError", () => {
  it("passes an Error through untouched", () => {
    const error = new TypeError("boom");
    expect(normalizeError(error)).toBe(error);
  });

  it("wraps a thrown string as a NonError so the throw site is findable", () => {
    const error = normalizeError("nope");
    expect(error.name).toBe("NonError");
    expect(error.message).toBe("Non-error thrown: nope");
  });

  it("rebuilds an error-shaped object, keeping its name and stack", () => {
    const error = normalizeError({
      message: "serialised across a worker",
      name: "RpcError",
      stack: "RpcError: serialised across a worker\n    at worker.js:1:1",
    });
    expect(error.name).toBe("RpcError");
    expect(error.message).toBe("serialised across a worker");
    expect(error.stack).toMatch(/worker\.js/u);
  });

  it("does not mistake a non-string message for an error shape", () => {
    const error = normalizeError({ message: 42 });
    expect(error.name).toBe("NonError");
    expect(error.message).toMatch(/"message":42/u);
  });

  it("handles null, undefined and cycles without throwing", () => {
    expect(normalizeError(null).message).toBe("Non-error thrown: null");
    expect(normalizeError(undefined).message).toBe(
      "Non-error thrown: undefined",
    );

    const cyclic = { a: 1 };
    cyclic.self = cyclic;
    expect(normalizeError(cyclic).message).toMatch(/Circular/u);
  });
});

describe("flattenContext", () => {
  it("joins nested keys with a dot so PostHog can filter on them", () => {
    expect(
      flattenContext({ request: { id: "r1", user: { plan: "pro" } } }),
    ).toStrictEqual({ "request.id": "r1", "request.user.plan": "pro" });
  });

  it("drops undefined rather than sending null", () => {
    expect(flattenContext({ a: undefined, b: null })).toStrictEqual({
      b: null,
    });
  });

  it("keeps booleans and finite numbers as-is, stringifies the rest", () => {
    expect(
      flattenContext({ ok: true, count: 3, nope: Number.NaN }),
    ).toStrictEqual({
      ok: true,
      count: 3,
      nope: "NaN",
    });
  });

  it("expands an Error value into name/message/stack", () => {
    const flat = flattenContext({ cause: new RangeError("out of range") });
    expect(flat["cause.name"]).toBe("RangeError");
    expect(flat["cause.message"]).toBe("out of range");
    expect(flat["cause.stack"]).toMatch(/RangeError/u);
  });

  it("serialises a Date to ISO and an array to JSON", () => {
    const flat = flattenContext({
      at: new Date("2026-07-27T00:00:00.000Z"),
      ids: [1, 2],
    });
    expect(flat["at"]).toBe("2026-07-27T00:00:00.000Z");
    expect(flat["ids"]).toBe("[1,2]");
  });

  it("stops recursing at depth 3 and stringifies what is left", () => {
    const flat = flattenContext({ a: { b: { c: { d: { e: 1 } } } } });
    expect(flat["a.b.c.d"]).toBe('{"e":1}');
  });

  it("truncates a string that would blow up the property", () => {
    const flat = flattenContext({ blob: "x".repeat(9000) });
    expect(flat["blob"].endsWith("… [truncated]")).toBeTruthy();
    expect(flat["blob"].length < 9000).toBeTruthy();
  });

  it("survives a cyclic object", () => {
    const cyclic = { name: "root" };
    cyclic.self = cyclic;
    expect(() => flattenContext({ cyclic })).not.toThrow();
  });
});

describe("mergeContext", () => {
  it("lets later objects win and ignores explicit undefined", () => {
    expect(
      mergeContext({ a: 1, b: 2 }, undefined, { b: 3, c: undefined }),
    ).toStrictEqual({ a: 1, b: 3 });
  });
});

describe("buildErrorProperties", () => {
  it("merges defaults under call-site context and strips distinctId", () => {
    expect(
      buildErrorProperties(
        { environment: "production", release: "abc123" },
        { distinctId: "user-1", screen: "checkout", release: "override" },
      ),
    ).toStrictEqual({
      environment: "production",
      release: "override",
      screen: "checkout",
    });
  });
});

describe("describeValue", () => {
  it("renders primitives and objects readably", () => {
    expect(describeValue(null)).toBe("null");
    expect(describeValue(7)).toBe("7");
    expect(describeValue({ a: 1 })).toBe('{"a":1}');
  });
});
