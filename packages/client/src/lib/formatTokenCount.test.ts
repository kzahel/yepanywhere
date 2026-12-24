import { describe, expect, it } from "vitest";
import { formatTokenCount } from "./formatTokenCount";

describe("formatTokenCount", () => {
  it("abbreviates from one thousand by default", () => {
    expect([0, 999, 1_000, 34_500, 2_500_000].map((n) => formatTokenCount(n)))
      // One casing everywhere: the same count reads the same on each surface.
      .toEqual(["0", "999", "1.0K", "34.5K", "2.5M"]);
  });

  it("keeps larger counts exact, whole and grouped where asked", () => {
    const usage = { exactBelow: 10_000 };
    expect(formatTokenCount(9_999, usage)).toBe("9,999");
    expect(formatTokenCount(2_505.4, usage)).toBe("2,505");
    expect(formatTokenCount(12_345, usage)).toBe("12.3K");
    expect(formatTokenCount(1_234_567, { exactBelow: Infinity })).toBe(
      "1,234,567",
    );
  });

  it("carries a count that rounds up to a thousand thousands", () => {
    expect(formatTokenCount(999_949)).toBe("999.9K");
    expect(formatTokenCount(999_950)).toBe("1.0M");
    expect(formatTokenCount(120_400, { thousandsDigits: 0 })).toBe("120K");
    expect(formatTokenCount(999_500, { thousandsDigits: 0 })).toBe("1.0M");
  });
});
