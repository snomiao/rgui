import { describe, expect, test } from "bun:test";
import { DEFAULT_RULE } from "../core/rule.js";
import { resolveTheme } from "../core/theme.js";
import type { LaneSource } from "./lane.js";
import { createSeriesSource } from "./timeseries.js";
import { lodStep } from "./view.js";

// Only the envelope paints rectangles. Compare the coordinates before canvas
// rasterization, including the exact min/max amplitudes and fractional scroll.
function envelope(source: LaneSource, zoomY = 1 / 256, scrollY = 0) {
  const view = { width: 640, height: 256, zoomY, scrollY };
  const rects: number[][] = [];
  const ctx: Partial<CanvasRenderingContext2D> = {
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
    fillRect(...args: number[]) { rects.push(args); },
  };
  source.draw(ctx as CanvasRenderingContext2D, view, {
    rule: DEFAULT_RULE,
    theme: resolveTheme("dark"),
    size: view,
    lodStep: lodStep(view),
    safeTop: 0,
    pointer: null,
  });
  return rects;
}

describe("series envelope", () => {
  test("empty and short series draw without a full block", () => {
    expect(envelope(createSeriesSource([], { immutableSamples: true }))).toEqual([]);
    const samples = new Float32Array([-0.5, 1, 0]);
    expect(envelope(createSeriesSource(samples, { immutableSamples: true }))).toEqual(
      envelope(createSeriesSource(samples)),
    );
  });

  test("immutable series reuse block extrema on aligned rows", () => {
    let reads = 0;
    const samples = new Proxy(new Float64Array(65_536), {
      get(target, key) {
        if (key !== "length") reads++;
        return Reflect.get(target, key, target);
      },
    });
    const source = createSeriesSource(samples, { immutableSamples: true });
    expect(reads).toBe(samples.length);
    reads = 0;
    expect(envelope(source)).toHaveLength(256);
    expect(reads).toBe(0);
  });

  test("split blocks, clipped ends and spikes match a full scan at every zoom", () => {
    const samples = Float64Array.from({ length: 65_553 }, (_, i) => Math.sin(i / 997));
    samples[63] = -9;
    samples[64] = 8;
    samples[246] = 7;
    samples[247] = -8;
    samples[samples.length - 1] = 12;
    for (const logScale of [false, true]) {
      const scan = createSeriesSource(samples, { logScale });
      const indexed = createSeriesSource(samples, { logScale, immutableSamples: true });
      for (const [span, offset] of [
        [512, -16.5], [256, 0], [246.75, 0], [135.3, 37.125], [90, 0.25],
        [64, 100.25], [63.99, 481], [1.5, 321], [300, 65_000.5],
      ] as const) {
        expect(envelope(indexed, 1 / span, offset)).toEqual(envelope(scan, 1 / span, offset));
      }
    }
  });

  test("NaN gaps and infinite values retain the raw scan's behavior", () => {
    const samples = new Float64Array(65_536);
    samples.fill(NaN, 0, 256);
    samples[300] = NaN;
    samples[700] = -Infinity;
    samples[900] = Infinity;
    const expected = envelope(createSeriesSource(samples));
    expect(expected).toHaveLength(255);
    expect(envelope(createSeriesSource(samples, { immutableSamples: true }))).toEqual(expected);
  });

  test("default sources read edits and a replaced immutable source builds fresh extrema", () => {
    const samples = new Float64Array(65_536);
    samples[0] = -1;
    samples[1] = 1;
    const live = createSeriesSource(samples);
    const indexed = () => createSeriesSource(samples, { immutableSamples: true });
    const before = envelope(indexed());
    expect(envelope(live)).toEqual(before);
    samples[2048] = -0.5;
    samples[2050] = 0.75;
    const after = envelope(live);
    expect(after[8]).not.toEqual(before[8]);
    expect(envelope(indexed())).toEqual(after);
  });
});
