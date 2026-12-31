import { expect, test } from "bun:test";
import type { GraphNode } from "../core/graph";
import { drawGraph } from "./graphLayer";

function card(id: string, y: number): GraphNode {
  return {
    id, title: id, x: 0, y, w: 200, h: 120,
    category: "model", inputs: [], outputs: [], fields: [],
  };
}

function paint(nodes: GraphNode[], rotated = false) {
  const titles: string[] = [];
  const ctx = new Proxy({
    canvas: { height: 800 },
    // At DPR 2 and y translation -200, world y=100..500 is visible.
    getTransform: () => ({ b: rotated ? 1 : 0, c: 0, d: 2, f: -200 }),
    fillText: (text: string) => titles.push(text),
  }, {
    get: (target, key) => Reflect.get(target, key) ?? (() => {}),
  }) as unknown as CanvasRenderingContext2D;
  const rg = drawGraph(ctx, { x: 0, y: -100, k: 1 }, { nodes, edges: [] });
  return { titles, rg };
}

test("skip vertical paint only while retaining geometry and near-edge labels", () => {
  const nodes = [card("above", -400), card("edge", -40), card("visible", 300), card("below", 800)];
  const { titles, rg } = paint(nodes);
  expect(titles).toEqual(["edge", "visible"]);
  expect(rg.nodes).toEqual(nodes);
  expect(paint(nodes, true).titles).toEqual(nodes.map((n) => n.title));
});

test("offscreen draw hooks and dynamic borders keep running", () => {
  const calls: string[] = [];
  const custom = card("custom", -500);
  custom.draw = () => { calls.push("draw"); };
  const dynamic = card("busy", 800);
  dynamic.busy = () => { calls.push("busy"); return false; };
  paint([custom, dynamic]);
  expect(calls).toEqual(["draw", "busy"]);
});
