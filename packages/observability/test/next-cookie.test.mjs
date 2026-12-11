import { describe, expect, it } from "bun:test";

import { distinctIdFromCookieHeader } from "../dist/next/cookie.js";

const cookieFor = (distinctId) =>
  `ph_phc_abc123_posthog=${encodeURIComponent(
    JSON.stringify({ distinct_id: distinctId, $sesid: [1, "a", 2] }),
  )}`;

describe("distinctIdFromCookieHeader", () => {
  it("reads distinct_id out of PostHog's cookie", () => {
    expect(distinctIdFromCookieHeader(cookieFor("user-42"))).toBe("user-42");
  });

  it("finds it among other cookies", () => {
    const header = `theme=dark; ${cookieFor("user-42")}; session=abc`;
    expect(distinctIdFromCookieHeader(header)).toBe("user-42");
  });

  it("skips a long cookie name with repeated PostHog prefixes", () => {
    const decoy = `${"ph_phc_".repeat(50_000)}nope=value`;
    expect(
      distinctIdFromCookieHeader(`${decoy}; ${cookieFor("user-42")}`),
    ).toBe("user-42");
  });

  it("accepts the array form Node hands over for repeated headers", () => {
    expect(
      distinctIdFromCookieHeader(["theme=dark", cookieFor("user-42")]),
    ).toBe("user-42");
  });

  it("returns null when the header is missing", () => {
    expect(distinctIdFromCookieHeader(undefined)).toBe(null);
    expect(distinctIdFromCookieHeader(null)).toBe(null);
    expect(distinctIdFromCookieHeader("")).toBe(null);
  });

  it("returns null when there is no PostHog cookie", () => {
    expect(distinctIdFromCookieHeader("theme=dark; session=abc")).toBe(null);
  });

  it("returns null rather than throwing on a corrupted payload", () => {
    expect(distinctIdFromCookieHeader("ph_phc_abc123_posthog=not%20json")).toBe(
      null,
    );
    expect(
      distinctIdFromCookieHeader("ph_phc_abc123_posthog=%7B%22a%22%3A1%7D"),
    ).toBe(null);
  });

  it("returns null when distinct_id is present but not a usable string", () => {
    const encoded = encodeURIComponent(JSON.stringify({ distinct_id: 7 }));
    expect(distinctIdFromCookieHeader(`ph_phc_abc123_posthog=${encoded}`)).toBe(
      null,
    );

    const blank = encodeURIComponent(JSON.stringify({ distinct_id: "" }));
    expect(distinctIdFromCookieHeader(`ph_phc_abc123_posthog=${blank}`)).toBe(
      null,
    );
  });
});
