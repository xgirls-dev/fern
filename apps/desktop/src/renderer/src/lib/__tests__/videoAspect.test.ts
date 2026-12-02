import { describe, expect, it } from "vitest";
import { dimensionsForAspect, VIDEO_ASPECT_RATIOS } from "../../hooks/useVideo";

describe("video aspect ratio & dimension sizing", () => {
  it("computes square, landscape, and portrait dimensions aligned to step multiples", () => {
    const targetPixels = 768 * 512;

    const sq = dimensionsForAspect(1, 1, targetPixels, 32);
    expect(sq.width).toBe(sq.height);
    expect(sq.width % 32).toBe(0);
    expect(sq.height % 32).toBe(0);

    const landscape = dimensionsForAspect(16, 9, targetPixels, 32);
    expect(landscape.width).toBeGreaterThan(landscape.height);
    expect(landscape.width % 32).toBe(0);
    expect(landscape.height % 32).toBe(0);

    const portrait = dimensionsForAspect(9, 16, targetPixels, 32);
    expect(portrait.height).toBeGreaterThan(portrait.width);
    expect(portrait.width).toBe(landscape.height);
    expect(portrait.height).toBe(landscape.width);
  });

  it("clamps dimensions within [256, 1280] and respects 16px steps", () => {
    const tiny = dimensionsForAspect(1, 1, 10_000, 16);
    expect(tiny.width).toBeGreaterThanOrEqual(256);
    expect(tiny.height).toBeGreaterThanOrEqual(256);
    expect(tiny.width % 16).toBe(0);

    const huge = dimensionsForAspect(16, 9, 5_000_000, 16);
    expect(huge.width).toBeLessThanOrEqual(1280);
    expect(huge.height).toBeLessThanOrEqual(1280);
    expect(huge.width % 16).toBe(0);
    expect(huge.height % 16).toBe(0);
  });

  it("offers auto, square, landscape, portrait, and custom aspect choices", () => {
    const values = VIDEO_ASPECT_RATIOS.map((r) => r.value);
    expect(values).toContain("auto");
    expect(values).toContain("1:1");
    expect(values).toContain("16:9");
    expect(values).toContain("9:16");
    expect(values).toContain("custom");
  });
});
