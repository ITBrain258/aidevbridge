import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "./random-id";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomId", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses crypto.randomUUID where it exists", () => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue("10000000-0000-4000-8000-000000000001");
    expect(randomId()).toBe("10000000-0000-4000-8000-000000000001");
  });

  // A WebView older than Safari 15.4 or Chrome 92: no `randomUUID`, but
  // `getRandomValues`.
  describe("without crypto.randomUUID", () => {
    /** A `crypto` without `randomUUID`, whose randomness sets every byte to
     * `fill`. */
    function withoutRandomUuid(fill: number): void {
      vi.stubGlobal("crypto", {
        getRandomValues: <T extends ArrayBufferView>(array: T): T => {
          new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(fill);
          return array;
        },
      });
    }

    it("sets version and variant with all bits set too", () => {
      withoutRandomUuid(0xff);
      expect(randomId()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    });

    it("sets version and variant with all bits clear too", () => {
      withoutRandomUuid(0x00);
      expect(randomId()).toBe("00000000-0000-4000-8000-000000000000");
    });

    it("returns the form of a UUID v4, which the backend accepts as an identifier", () => {
      const real = crypto;
      vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
      const ids = new Set(Array.from({ length: 50 }, () => randomId()));
      for (const id of ids) expect(id).toMatch(UUID_V4);
      expect(ids.size).toBe(50);
    });
  });
});
