// Stale-client check (docs/arch/protocol.md `client_version`): the pure
// predicate behind the refresh modal — the modal itself is DOM and is
// covered by the e2e flow (hello arrives once per connection).
import { describe, expect, it } from "vitest";

import { versionMismatch } from "./update";

describe("versionMismatch", () => {
  it("flags a mismatch in either direction (the modal only offers refresh)", () => {
    expect(versionMismatch("0.0.33", "0.0.34")).toBe(true);
    expect(versionMismatch("0.0.34", "0.0.33")).toBe(true);
  });

  it("passes on equal versions", () => {
    expect(versionMismatch("0.0.34", "0.0.34")).toBe(false);
  });

  it("a server without a version file cannot detect a mismatch", () => {
    expect(versionMismatch("0.0.34", undefined)).toBe(false);
  });
});
