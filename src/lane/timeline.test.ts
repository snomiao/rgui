import { expect, test } from "bun:test";
import { nowFrameDelay } from "./timeline.js";

test("a slow now marker still wakes at the next clock second", () => {
  expect(nowFrameDelay(0, 86_400)).toBe(1000);
  expect(nowFrameDelay(12_750, 86_400)).toBe(250);
  expect(nowFrameDelay(-250, 86_400)).toBe(250);
});

test("a moving now marker tracks subpixel motion and keeps the close-zoom cadence", () => {
  expect(nowFrameDelay(0, 1600)).toBe(200);
  expect(nowFrameDelay(0, 1)).toBe(33);
  expect(nowFrameDelay(999, 86_400)).toBe(33);
});
