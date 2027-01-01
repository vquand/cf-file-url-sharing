import { describe, expect, it } from "vitest";
import { qrMatrix } from "../src/lib/qr";

describe("qrMatrix", () => {
  it("draws finder patterns and grows with the payload", () => {
    const small = qrMatrix("http://example.com/AbCd1234");
    const large = qrMatrix("https://example.org/" + "a".repeat(120));
    expect(small.length).toBe(29);
    expect(large.length).toBeGreaterThan(small.length);
    expect(small.every((row) => row.length === small.length)).toBe(true);
    // Top-left finder: 7x7 dark border, light inner ring, dark 3x3 center.
    for (let i = 0; i < 7; i++) {
      expect(small[0][i]).toBe(true);
      expect(small[i][0]).toBe(true);
      expect(small[6][i]).toBe(true);
      expect(small[i][6]).toBe(true);
    }
    expect(small[1][1]).toBe(false);
    expect(small[3][3]).toBe(true);
  });

  it("handles UTF-8 text and rejects payloads beyond version 40", () => {
    expect(qrMatrix("你好，世界 😀").length).toBe(25);
    expect(() => qrMatrix("a".repeat(3000))).toThrow();
  });
});
