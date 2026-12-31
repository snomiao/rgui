import { describe, expect, test } from "bun:test";
import {
  finerStep,
  gridLevels,
  readableStep,
  snap,
  sizeLayerStep,
  snapNodeSize,
  snapSizeRadix,
} from "./grid";
import {
  bodyRect,
  childrenOf,
  containmentOf,
  contentScale,
  demoGraph,
  descendantsOf,
  flowAxis,
  inSide,
  inputPortPos,
  nodeHeight,
  nodeMinHeight,
  nodeMinWidth,
  nodeScale,
  orgChartGraph,
  outSide,
  outputPortPos,
  NODE_COL_W,
  NODE_ROW_H,
  type Edge,
  type Flow,
  type GraphNode,
} from "./graph";
import { kindColor, categoryColor, KIND_COLOR } from "../render/graphLayer";
import {
  panelCoverage,
  panelSnap,
  PANEL,
  type Panel,
  type PanelRect,
} from "../render/panelLayer";
import { buildRenderGraph, pseudoRect } from "./lod";
import {
  clampSize,
  computePortLayout,
  flushSegments,
  resolveOverlap,
  snapConnections,
} from "./pack";
import { layoutDenseGraph, layoutGraph } from "./layout";
import {
  gripBase,
  gripRescale,
  gripResize,
  MAX_SCALE,
  MIN_SCALE,
} from "./grip";
import { DEFAULT_RULE } from "./rule";
import {
  aggregate,
  fieldSummarize,
  ordered,
  quantile,
  topK,
} from "./aggregate";

const mkNode = (
  id: string,
  x: number,
  y: number,
  w = 200,
  fields = 2,
): GraphNode => ({
  id,
  title: id,
  category: "source",
  x,
  y,
  w,
  inputs: [],
  outputs: [],
  fields: Array.from({ length: fields }, (_, i) => [`f${i}`, "v"]),
});

describe("readable grid math (radix layers)", () => {
  test("readableStep picks the finest radix-power step >= minPx", () => {
    expect(readableStep(1, 48, 8)).toBe(64); // 8^2
    expect(readableStep(0.5, 48, 8)).toBe(512); // raw 96 → 8^3? no: 8^ceil(log8 96)=512? log8(96)=2.19→512
    expect(readableStep(8, 48, 8)).toBe(8); // raw 6 → 8^1
  });

  test("major level always renders >= minPx on screen", () => {
    for (const k of [1e-4, 0.03, 0.31, 1, 2.7, 42, 1e4]) {
      const [major] = gridLevels(k, 48);
      expect(major!.px).toBeGreaterThanOrEqual(48 - 1e-9);
    }
  });

  test("finerStep is one radix layer down", () => {
    expect(finerStep(64, 8)).toBe(8);
    expect(finerStep(8, 8)).toBe(1);
  });

  test("sizeLayerStep: the layer a size lives on", () => {
    expect(sizeLayerStep(200, 8)).toBe(64); // 4 grids @64
    expect(sizeLayerStep(8, 8)).toBe(1); // 8 grids @1
    expect(sizeLayerStep(513, 8)).toBe(512);
  });

  test("nodeScale: per-axis layers; w and h may differ", () => {
    // tall-narrow: w=64 lives on layer 8 (8 grids), h=512 on layer 64
    const tall = { ...mkNode("t", 0, 0, 64, 1), h: 512 };
    expect(nodeScale(tall, 8)).toEqual({ x: 8, y: 64 });
  });

  test("node-size law: 1..radix grids, promote past the limit", () => {
    // 9 grids at layer 1 (radix 8) → 2 grids at the next layer
    expect(snapSizeRadix(9, 8, 1)).toBe(16);
    expect(snapSizeRadix(8, 8, 1)).toBe(8); // exactly the limit stays
    expect(snapSizeRadix(3.2, 8, 1)).toBe(4);
    expect(snapSizeRadix(200, 8, 1)).toBe(256); // 25 grids@8 → 4 grids@64
    expect(snapSizeRadix(512, 8, 1)).toBe(512); // 8 grids@64 ok
  });

  test("snap", () => {
    expect(snap(33, 20)).toBe(40);
    expect(snap(-33, 20)).toBe(-40);
  });
});

describe("一格一物 pack", () => {
  test("overlap pushes to flush contact", () => {
    const a = mkNode("a", 100, 100);
    const b = mkNode("b", 0, 0);
    // drop b overlapping a's bottom → flush at a's bottom edge
    const r = resolveOverlap(b, 118, 160, [a, b], {
      alignSnap: 40,
      direction: "ltr",
    });
    expect(r.y).toBe(100 + nodeHeight(a));
    expect(r.x).toBe(100); // left-aligned (readable start)
  });

  test("horizontal snap aligns tops", () => {
    const a = mkNode("a", 100, 100);
    const b = mkNode("b", 0, 0);
    const r = resolveOverlap(b, 260, 125, [a, b], {
      alignSnap: 40,
      direction: "ltr",
    });
    expect(r.x).toBe(300);
    expect(r.y).toBe(100);
  });

  test("flushSegments finds the shared edge", () => {
    const a = mkNode("a", 0, 0);
    const b = mkNode("b", 0, nodeHeight(mkNode("a", 0, 0)));
    const segs = flushSegments([a, b]);
    expect(segs.length).toBe(1);
    expect(segs[0]!.axis).toBe("h");
  });

  test("contact pruning preserves pair order and the flush tolerance", () => {
    const center = mkNode("center", 0, 0);
    const left = mkNode("left", -200.009, 0);
    const below = mkNode("below", 0, nodeHeight(center) + 0.009);
    const far = mkNode("far", 200.011, 0);
    const segments = flushSegments([center, far, below, left]);
    expect(segments.map(({ a, b, axis }) => [a.id, b.id, axis])).toEqual([
      ["center", "below", "h"],
      ["center", "left", "v"],
    ]);
  });

  test("incident edges stay scoped to the node, port and direction", () => {
    const center = mkNode("m/1", 0, 0);
    const left = mkNode("l", -400, 0);
    const right = mkNode("r", 400, 0);
    const port = { id: "p/1", label: "audio", kind: "audio" as const };
    center.inputs = [port];
    center.outputs = [port, { ...port, id: "p/2" }];
    left.inputs = right.inputs = right.outputs = [port];
    const nodes = [center, left, right];
    const edges = [
      { from: { node: "m/1", port: "p/1" }, to: { node: "l", port: "p/1" } },
      { from: { node: "m/1", port: "p/2" }, to: { node: "r", port: "p/1" } },
      { from: { node: "r", port: "p/1" }, to: { node: "m/1", port: "p/1" } },
    ];
    const layout = computePortLayout({ nodes, edges }, nodes, []);
    expect(layout.get("m/1/out/p/1")?.edge).toBe("left");
    expect(layout.get("m/1/out/p/2")?.edge).toBe("right");
    expect(layout.get("m/1/in/p/1")?.edge).toBe("right");
  });

  test("clampSize stops growth at a neighbor", () => {
    const a = mkNode("a", 0, 0);
    const right = mkNode("r", 300, 0);
    const { w } = clampSize(a, 400, nodeHeight(a), [a, right]);
    expect(w).toBe(300);
  });

  // A host that re-maps its graph mid-drag hands rgui a FRESH object for the
  // same id. Self-exclusion compares ids, not identity, or the dragged node
  // treats its own twin as an obstacle.
  describe("a same-id twin is never its own obstacle", () => {
    test("clampSize does not shrink against a displaced twin", () => {
      const a = mkNode("a", 0, 0);
      const twin = mkNode("a", 40, 0); // same id, re-mapped a little to the right
      // reference-based self-exclusion would cap w at the twin's edge (40)
      const { w } = clampSize(a, 400, nodeHeight(a), [twin]);
      expect(w).toBe(400);
    });

    test("clampSize caps height against a real neighbor, not the twin", () => {
      const a = mkNode("a", 0, 0);
      const twin = mkNode("a", 0, 30);
      const below = mkNode("b", 0, 500);
      const { h } = clampSize(a, a.w, 900, [twin, below]);
      expect(h).toBe(500);
    });

    test("resolveOverlap does not push a node off its own twin", () => {
      const a = mkNode("a", 100, 100);
      const twin = mkNode("a", 100, 100);
      const r = resolveOverlap(a, 100, 100, [twin], {
        alignSnap: 40,
        direction: "ltr",
      });
      expect(r).toEqual({ x: 100, y: 100 });
    });
  });
});

// --- flow direction + snap-connect ---------------------------------------

/** a node wired for flow: one input `in`, one output `out`, both `text` */
const mkIO = (
  id: string,
  x: number,
  y: number,
  flow: Flow = "ltr",
  kind = "text",
  opts: { inputs?: number; outputs?: number } = {},
): GraphNode => ({
  id,
  title: id,
  category: "model",
  flow,
  x,
  y,
  w: 200,
  inputs: Array.from({ length: opts.inputs ?? 1 }, (_, i) => ({
    id: `in${i}`,
    label: `in${i}`,
    kind,
  })),
  outputs: Array.from({ length: opts.outputs ?? 1 }, (_, i) => ({
    id: `out${i}`,
    label: `out${i}`,
    kind,
  })),
  fields: [],
});

describe("flow direction", () => {
  test("default ltr: inputs left, outputs right", () => {
    const n = mkIO("n", 0, 0);
    expect(inSide(n)).toBe("left");
    expect(outSide(n)).toBe("right");
    expect(inputPortPos(n, 0)[0]).toBe(n.x);
    expect(outputPortPos(n, 0)[0]).toBe(n.x + n.w);
  });

  test("rtl mirrors the edges without moving the rows", () => {
    const l = mkIO("l", 0, 0, "ltr");
    const r = mkIO("r", 0, 0, "rtl");
    expect(inSide(r)).toBe("right");
    expect(outSide(r)).toBe("left");
    expect(inputPortPos(r, 0)[0]).toBe(r.x + r.w);
    // same row: only the edge changed
    expect(inputPortPos(r, 0)[1]).toBe(inputPortPos(l, 0)[1]);
  });

  test("ttb puts ports on the caps, pitched by column", () => {
    const n = mkIO("n", 0, 0, "ttb", "text", { inputs: 2, outputs: 2 });
    expect(inSide(n)).toBe("top");
    expect(outSide(n)).toBe("bottom");
    expect(flowAxis(n)).toBe("v");
    expect(inputPortPos(n, 0)[1]).toBe(n.y);
    expect(outputPortPos(n, 0)[1]).toBe(n.y + nodeHeight(n));
    // consecutive ports march across by one column
    expect(inputPortPos(n, 1)[0] - inputPortPos(n, 0)[0]).toBe(NODE_COL_W);
  });

  test("btt is ttb reversed", () => {
    const n = mkIO("n", 0, 0, "btt");
    expect(inSide(n)).toBe("bottom");
    expect(outSide(n)).toBe("top");
  });
});

describe("snap-connect", () => {
  /** b placed flush to a's right edge, port rows aligned */
  const pair = (aFlow: Flow = "ltr", bFlow: Flow = "ltr") => {
    const a = mkIO("a", 0, 0, aFlow);
    const b = mkIO("b", a.x + a.w, 0, bFlow);
    return [a, b] as const;
  };

  test("flush + facing + same kind → a temp edge appears", () => {
    const [a, b] = pair();
    const edges = snapConnections([a, b]);
    expect(edges.length).toBe(1);
    expect(edges[0]!.from).toEqual({ node: "a", port: "out0" });
    expect(edges[0]!.to).toEqual({ node: "b", port: "in0" });
    expect(edges[0]!.temp).toBe(true);
  });

  test("pulling the nodes apart breaks it — no state, pure geometry", () => {
    const [a, b] = pair();
    expect(snapConnections([a, b]).length).toBe(1);
    b.x += 1; // no longer flush
    expect(snapConnections([a, b])).toEqual([]);
  });

  test("wrong direction: b's OUTPUT faces a's output → nothing", () => {
    // b is rtl, so its outputs sit on its left edge, meeting a's outputs
    const [a, b] = pair("ltr", "rtl");
    expect(snapConnections([a, b])).toEqual([]);
  });

  test("an rtl pipeline wires right-to-left: the right node feeds the left", () => {
    // both rtl: b's outputs sit on its left edge, a's inputs on its right —
    // they meet at the seam, so data flows b → a even though b is downstream
    // in x. Direction comes from the ports, never from the geometry.
    const [a, b] = pair("rtl", "rtl");
    const edges = snapConnections([a, b]);
    expect(edges.length).toBe(1);
    expect(edges[0]!.from.node).toBe("b");
    expect(edges[0]!.to.node).toBe("a");
  });

  test("incompatible kinds never snap", () => {
    const a = mkIO("a", 0, 0, "ltr", "image");
    const b = mkIO("b", 200, 0, "ltr", "audio");
    expect(snapConnections([a, b])).toEqual([]);
  });

  test("a custom gate can widen (or close) compatibility", () => {
    const a = mkIO("a", 0, 0, "ltr", "image");
    const b = mkIO("b", 200, 0, "ltr", "audio");
    expect(snapConnections([a, b], { gate: () => true }).length).toBe(1);
    const [c, d] = pair();
    expect(snapConnections([c, d], { gate: () => false })).toEqual([]);
  });

  test("misaligned port rows do not capture", () => {
    const a = mkIO("a", 0, 0);
    const b = mkIO("b", 200, 0);
    b.y = NODE_ROW_H * 2; // rows more than half a pitch apart
    // still flush (heights overlap), but the ports no longer meet
    expect(flushSegments([a, b]).length).toBe(1);
    expect(snapConnections([a, b])).toEqual([]);
  });

  test("vertical flow snaps through a horizontal seam", () => {
    const a = mkIO("a", 0, 0, "ttb");
    const b = mkIO("b", 0, nodeHeight(mkIO("a", 0, 0, "ttb")), "ttb");
    const edges = snapConnections([a, b]);
    expect(edges.length).toBe(1);
    expect(edges[0]!.from.node).toBe("a");
    expect(edges[0]!.to.node).toBe("b");
  });

  test("an input already wired by the host is not stolen", () => {
    const [a, b] = pair();
    const existing: Edge[] = [
      { from: { node: "z", port: "out0" }, to: { node: "b", port: "in0" } },
    ];
    expect(snapConnections([a, b], { existing })).toEqual([]);
  });

  test("each port takes at most one snapped wire", () => {
    // one output, two inputs on b, both within tolerance of the same row
    const a = mkIO("a", 0, 0);
    const b = mkIO("b", 200, 0, "ltr", "text", { inputs: 2 });
    const edges = snapConnections([a, b]);
    expect(edges.length).toBe(1);
    expect(edges[0]!.to.port).toBe("in0"); // nearest row wins
  });
});

describe("semantic-zoom LOD", () => {
  test("full detail at k=1, single pseudo far out", () => {
    const g = demoGraph();
    expect(buildRenderGraph(g, 1).pseudo.length).toBe(0);
    const far = buildRenderGraph(g, 0.01);
    expect(far.nodes.length).toBe(0);
    expect(far.pseudo.length).toBe(1);
  });

  test("distance pruning respects connected budgets and projected gaps", () => {
    const a = mkNode("a", 0, 0);
    const b = mkNode("b", 500, 0);
    a.outputs = [{ id: "o", label: "o", kind: "text" }];
    b.inputs = [{ id: "i", label: "i", kind: "text" }];
    const nodes = [b, a];
    const edges = [{ from: { node: "a", port: "o" }, to: { node: "b", port: "i" } }];
    // Keep minimum-width title chips from overlapping and forcing a second merge.
    const rule = { ...DEFAULT_RULE, pseudo: { ...DEFAULT_RULE.pseudo, w: 20 } };
    // The unprojected gap is 30 px, between the two budgets.
    expect(buildRenderGraph({ nodes, edges: [] }, 0.1, rule).pseudo).toHaveLength(2);
    const wired = buildRenderGraph({ nodes, edges }, 0.1, rule);
    expect(wired.pseudo[0]?.members.map((n) => n.id)).toEqual(["a", "b"]);
    // A 60 px gap becomes 15 px under horizontal foreshortening.
    b.x = 800;
    const flat = { nodes, edges: [] };
    expect(buildRenderGraph(flat, 0.1, rule).pseudo).toHaveLength(2);
    expect(buildRenderGraph(flat, 0.1, rule, [0.25, 0, 0, 1]).pseudo).toHaveLength(1);
  });

  test("pseudo exposes only open ports", () => {
    const g = demoGraph();
    const far = buildRenderGraph(g, 0.01);
    const p = far.pseudo[0]!;
    // all internal wires dissolved; only unconnected ports remain
    const labels = [...p.inputs, ...p.outputs].map((x) => x.label).sort();
    expect(labels).toEqual(["image", "json.txt"]);
  });
});

describe("snap beats location (merge priority)", () => {
  test("a stack RGs together: one member's threshold collapses ALL", () => {
    const short = mkNode("short", 0, 0, 200, 1); // h = 68
    const tall = mkNode("tall", 0, nodeHeight(mkNode("short", 0, 0, 200, 1)), 200, 6); // h = 178
    const g = { nodes: [short, tall], edges: [] };
    // k=1: short 68px < collapseSnappedPx 84 → whole stack collapses,
    // even though tall (178px) is comfortably readable
    const rg = buildRenderGraph(g, 1);
    expect(rg.nodes.length).toBe(0);
    expect(rg.pseudo.length).toBe(1);
    expect(rg.pseudo[0]!.members.length).toBe(2);
  });

  test("a flush stack collapses earlier than loose nodes", () => {
    const a = mkNode("a", 0, 0);
    const b = mkNode("b", 0, nodeHeight(mkNode("a", 0, 0))); // flush under a
    const far = mkNode("far", 900, 0); // isolated
    const g = { nodes: [a, b, far], edges: [] };
    // between collapsePx/h (~0.62) and collapseSnappedPx/h (~0.93):
    const rg = buildRenderGraph(g, 0.8);
    const pseudoIds = rg.pseudo.map((p) => p.id).join(",");
    expect(pseudoIds).toContain("a");
    expect(pseudoIds).toContain("b");
    expect(rg.nodes.map((n) => n.id)).toEqual(["far"]); // loose node stays
    expect(rg.pseudo.length).toBe(1); // one merged stack
  });
});

describe("RG monotonicity (zoom-out hysteresis)", () => {
  test("carried memberships keep a block together at a coarser scale", () => {
    // two eligible nodes too far apart to merge naturally
    const a = mkNode("a", 0, 0, 200, 1);
    const b = mkNode("b", 5000, 0, 200, 1);
    const g = { nodes: [a, b], edges: [] };
    const k = 0.5; // both unreadable (68px*0.5=34 < 56), gap 4800*0.5 huge
    const free = buildRenderGraph(g, k);
    expect(free.pseudo.length).toBe(2); // separate blocks normally
    const carried = buildRenderGraph(g, k, undefined, undefined, [["a", "b"]]);
    expect(carried.pseudo.length).toBe(1); // carry keeps them one block
    expect(carried.pseudo[0]!.members.length).toBe(2);
  });
});

describe("flow order", () => {
  test("pseudo members sort by data flow, not insertion order", () => {
    // insert REVERSED: sink first, source last
    const a = mkNode("a", 0, 0, 200, 1);
    const b = mkNode("b", 0, nodeHeight(mkNode("a", 0, 0, 200, 1)), 200, 1);
    for (const n of [a, b]) {
      n.outputs = [{ id: "o", label: "o", kind: "text" as const }];
      n.inputs = [{ id: "i", label: "i", kind: "text" as const }];
    }
    const g = {
      nodes: [b, a], // insertion order: b, a
      edges: [{ from: { node: "a", port: "o" }, to: { node: "b", port: "i" } }],
    };
    const rg = buildRenderGraph(g, 0.5); // flush stack collapses
    expect(rg.pseudo.length).toBe(1);
    // flow order: a (source) before b (sink) despite insertion order
    expect(rg.pseudo[0]!.members.map((m) => m.id)).toEqual(["a", "b"]);
    expect(rg.pseudo[0]!.title).toBe("a +1");
  });
});

describe("chain contraction", () => {
  test("middles contract into one link; endpoints stay", () => {
    // A → B → C → D → E, spread FAR apart (proximity would never merge);
    // middles are short, endpoints tall
    const A = mkNode("A", 0, 0, 200, 6); // tall, readable
    const B = mkNode("B", 900, 0, 200, 1); // short middles
    const C = mkNode("C", 1800, 0, 200, 1);
    const D = mkNode("D", 2700, 0, 200, 1);
    const E = mkNode("E", 3600, 0, 200, 6); // tall, readable
    for (const n of [A, B, C, D, E]) {
      n.outputs = [{ id: "o", label: "o", kind: "text" as const }];
      n.inputs = [{ id: "i", label: "i", kind: "text" as const }];
    }
    const g = {
      nodes: [A, B, C, D, E],
      edges: [
        { from: { node: "A", port: "o" }, to: { node: "B", port: "i" } },
        { from: { node: "B", port: "o" }, to: { node: "C", port: "i" } },
        { from: { node: "C", port: "o" }, to: { node: "D", port: "i" } },
        { from: { node: "D", port: "o" }, to: { node: "E", port: "i" } },
      ],
    };
    // k=0.7: middles (h=68 → 47.6px) unreadable; endpoints (178 → 125px) fine
    const rg = buildRenderGraph(g, 0.7);
    expect(rg.nodes.map((n) => n.id).sort()).toEqual(["A", "E"]);
    expect(rg.pseudo.length).toBe(1);
    expect(rg.pseudo[0]!.members.length).toBe(3);
    expect(rg.pseudo[0]!.title).toBe("⋯ ×3");
    // wiring: A → link → E
    const kinds = rg.edges.map((e) => `${e.from.at}->${e.to.at}`).sort();
    expect(kinds).toEqual(["node->pseudo", "pseudo->node"]);
  });
});

describe("pseudo size law", () => {
  test("merged blocks snap their size to their scale's grid", () => {
    const g = demoGraph();
    const rg = buildRenderGraph(g, 0.05); // one big block
    const p = rg.pseudo[0]!;
    const r = pseudoRect(p, 0.05);
    const stepW = sizeLayerStep(r.w, 8);
    const stepH = sizeLayerStep(r.h, 8);
    expect(Math.abs(r.w % stepW)).toBeCloseTo(0, 6);
    expect(Math.abs(r.h % stepH)).toBeCloseTo(0, 6);
    // integer 1..8 grids at its own layer
    expect(r.w / stepW).toBeGreaterThanOrEqual(1);
    expect(r.w / stepW).toBeLessThanOrEqual(8);
  });
});

describe("cascading RG", () => {
  test("a block overlapping a readable node absorbs it", () => {
    // two short nodes merge into an enclosure block; a readable tall node
    // sits INSIDE that enclosure → it must RG into the block too
    const a = mkNode("a", 0, 0, 200, 1); // short → collapses at k=0.7
    const b = mkNode("b", 0, 600, 200, 1); // short, far below (same cluster? no—too far)
    const c = mkNode("c", 40, 200, 200, 6); // tall (readable), between them
    // force a+b into one cluster via connection at close gap: instead place
    // them near each other vertically around c so the enclosure covers c
    a.y = 100; b.y = 420; // gap 252wu*0.7=176px > budgets... use flush chain:
    // simplest: snap a and b to c? Instead: make a and b flush-stacked pair
    // whose enclosure box (min size at k) overlaps c.
    b.x = 0; b.y = 100 + nodeHeight(a); // flush under a
    c.x = 40; c.y = 120; c.w = 200; // sits on top of the pair's enclosure
    const g = { nodes: [a, b, c], edges: [] };
    const rg = buildRenderGraph(g, 0.7);
    // c must be absorbed: no expanded nodes left, one block with all three
    expect(rg.nodes.length).toBe(0);
    expect(rg.pseudo.length).toBe(1);
    expect(rg.pseudo[0]!.members.length).toBe(3);
  });
});

describe("auto-layout", () => {
  test("layers follow connections; pinned stays put", () => {
    const g = demoGraph();
    const cam = g.nodes.find((n) => n.id === "cam")!;
    cam.pinned = true;
    const before = { x: cam.x, y: cam.y };
    const pos = layoutGraph(g);
    expect(pos.has("cam")).toBe(false); // pinned excluded
    expect(cam.x).toBe(before.x);
    // vision consumes cam? cam is pinned/excluded — stt is downstream of mic
    const mic = pos.get("mic")!;
    const stt = pos.get("stt")!;
    const voice = pos.get("voice")!;
    expect(stt.x).toBeGreaterThan(mic.x);
    expect(voice.x).toBeGreaterThan(stt.x);
    // grid snapped
    for (const p of pos.values()) {
      expect(Math.abs(p.x % 20)).toBe(0);
      expect(Math.abs(p.y % 20)).toBe(0);
    }
  });
});

describe("dense workflow auto-layout", () => {
  const edge = (from: string, to: string, port = "p"): Edge => ({
    from: { node: from, port },
    to: { node: to, port },
  });

  test("contracts only maximal directed one-out/one-in chains", () => {
    const nodes = ["a", "b", "c", "d", "e"].map((id) => mkNode(id, 3, 7, 101, 1));
    const graph = {
      nodes,
      edges: [edge("a", "b"), edge("a", "b", "parallel"), edge("b", "c"), edge("c", "d"), edge("c", "e")],
    };
    const result = layoutDenseGraph(graph, { gridStep: 20 });
    expect(result.chains).toContainEqual(["a", "b", "c"]);
    const a = result.nodes.get("a")!;
    const b = result.nodes.get("b")!;
    const c = result.nodes.get("c")!;
    expect(b.x).toBe(a.x + a.w);
    expect(c.x).toBe(b.x + b.w);
    expect(a.y).toBe(b.y);
    expect(b.y).toBe(c.y);
  });

  test("leaves a main-grid gap at fan-out and fan-in boundaries", () => {
    const nodes = ["root", "left", "right", "join"].map((id) => mkNode(id, 0, 0, 100, 1));
    const result = layoutDenseGraph({
      nodes,
      edges: [edge("root", "left"), edge("root", "right"), edge("left", "join"), edge("right", "join")],
    }, { gridStep: 20, gapCells: 1 });
    const root = result.nodes.get("root")!;
    const left = result.nodes.get("left")!;
    const right = result.nodes.get("right")!;
    const join = result.nodes.get("join")!;
    expect(Math.min(left.x, right.x) - (root.x + root.w)).toBeGreaterThanOrEqual(20);
    expect(join.x - Math.max(left.x + left.w, right.x + right.w)).toBeGreaterThanOrEqual(20);
  });

  test("snaps positions and sizes and guarantees zero overlap", () => {
    const nodes = ["a", "b", "c", "d", "e", "f"].map((id, i) => mkNode(id, 13 * i, 17 * i, 101 + i, i % 3));
    const result = layoutDenseGraph({
      nodes,
      edges: [edge("a", "c"), edge("b", "c"), edge("c", "d"), edge("c", "e"), edge("e", "f")],
    }, { gridStep: 20 });
    const rects = [...result.nodes.values()];
    for (const r of rects) {
      expect(r.x % 20).toBe(0);
      expect(r.y % 20).toBe(0);
      expect(r.w % 20).toBe(0);
      expect(r.h % 20).toBe(0);
    }
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i]!;
      const b = rects[j]!;
      const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      expect(overlap).toBe(false);
    }
  });

  test("places every acyclic non-chain edge downstream and is deterministic", () => {
    const graph = {
      nodes: ["s", "a", "b", "t"].map((id, i) => mkNode(id, i * 13, i * 17, 100, 1)),
      edges: [edge("s", "a"), edge("s", "b"), edge("a", "t"), edge("b", "t")],
    };
    const first = layoutDenseGraph(graph, { gridStep: 20 });
    const second = layoutDenseGraph(graph, { gridStep: 20 });
    expect([...second.nodes]).toEqual([...first.nodes]);
    for (const e of graph.edges) {
      const a = first.nodes.get(e.from.node)!;
      const b = first.nodes.get(e.to.node)!;
      expect(b.x).toBeGreaterThan(a.x + a.w);
    }
  });
});

describe("data merge rules", () => {
  test("numeric reducers", () => {
    expect(aggregate(["0.5", "0.8", "0.3"], "max")).toBe("0.8");
    expect(aggregate(["0.5", "0.8", "0.3"], "min")).toBe("0.3");
    expect(aggregate(["1", "2", "3"], "sum")).toBe("6");
    expect(aggregate(["1", "2"], "mean")).toBe("1.5");
    expect(aggregate(["3", "1", "9"], "range")).toBe("1–9");
  });
  test("众数 mode works for text and numbers", () => {
    expect(aggregate(["ja", "en", "ja"], "mode")).toBe("ja ×2");
    expect(aggregate(["a", "b"], "mode")).toBe("a");
  });
  test("集合 set joins distinct values", () => {
    expect(aggregate(["mic-1", "mic-2", "mic-1"], "set")).toBe("mic-1, mic-2");
  });
  test("same / custom", () => {
    expect(aggregate(["x", "x"], "same")).toBe("x");
    expect(aggregate(["x", "y", "z"], "same")).toBe("mixed (3)");
    expect(aggregate(["a", "b"], (v) => v.join("|"))).toBe("a|b");
  });

  test("booleans are a lattice: OR ≡ max, AND ≡ min", () => {
    // max/min work directly on booleans, keeping the input vocabulary
    expect(aggregate(["on", "off"], "max")).toBe("on");
    expect(aggregate(["on", "off"], "min")).toBe("off");
    expect(aggregate(["true", "false"], "max")).toBe("true");
    expect(aggregate(["yes", "yes"], "min")).toBe("yes");
    // any/all are aliases
    expect(aggregate(["on", "off"], "any")).toBe("on");
    expect(aggregate(["on", "off"], "all")).toBe("off");
  });
  test("node-declared fieldRules win over host map and fallback", () => {
    const a = {
      ...mkNode("a", 0, 0),
      fields: [["score", "0.5"], ["vad", "off"]] as [string, string][],
      fieldRules: { score: "max" as const, vad: "any" as const },
    };
    const b = {
      ...mkNode("b", 0, 0),
      fields: [["score", "0.8"], ["vad", "on"]] as [string, string][],
    };
    // no host config at all — the node's own rules apply
    const out = fieldSummarize()([a, b], {
      collapsed: true,
      level: "pseudo",
      screen: { w: 200, h: 100 },
    });
    expect(out).toEqual({
      kind: "kv",
      rows: [["score", "0.8"], ["vad", "on"]],
    });
  });

  test("fieldSummarize merges member fields into kv rows", () => {
    const a = {
      ...mkNode("a", 0, 0),
      fields: [["lang", "ja"], ["score", "0.5"]] as [string, string][],
    };
    const b = {
      ...mkNode("b", 0, 0),
      fields: [["lang", "ja"], ["score", "0.8"]] as [string, string][],
    };
    const f = fieldSummarize({ score: "max" });
    const out = f([a, b], { collapsed: true, level: "pseudo", screen: { w: 200, h: 100 } });
    expect(out).toEqual({ kind: "kv", rows: [["lang", "ja ×2"], ["score", "0.8"]] });
  });
});

describe("merge combinators extend the simple rules", () => {
  test("ordered: severity 'worst' and time 'latest' are just max", () => {
    const worst = ordered(["ok", "warn", "error"]);
    expect(aggregate(["ok", "error", "warn"], worst)).toBe("error");
    const latest = ordered((v) => Date.parse(v), "max");
    expect(
      aggregate(["2026-01-01", "2026-07-08", "2025-12-31"], latest),
    ).toBe("2026-07-08");
  });
  test("median: plain rule, robust middle", () => {
    expect(aggregate(["1", "9", "5"], "median")).toBe("5");
    expect(aggregate(["1", "9"], "median")).toBe("5");
  });
  test("quantile: advanced combinator for the rare p95 case", () => {
    expect(
      parseFloat(aggregate(["1", "2", "3", "4", "100"], quantile(0.95))),
    ).toBeCloseTo(80.8, 6);
    expect(aggregate(["1", "9", "5"], quantile(0.5))).toBe("5");
  });
  test("topK: histogram generalizes mode", () => {
    const vals = ["en", "ja", "en", "de", "ja", "en"];
    expect(aggregate(vals, topK(2))).toBe("en ×3, ja ×2");
    expect(aggregate(vals, topK(1))).toBe(aggregate(vals, "mode"));
  });
});

describe("rg rule", () => {
  test("defaults are sane", () => {
    expect(DEFAULT_RULE.radix).toBe(8);
    expect(DEFAULT_RULE.clusterGapConnectedPx).toBeGreaterThan(
      DEFAULT_RULE.clusterGapPx,
    );
  });
});

describe("containment", () => {
  test("childrenOf / descendantsOf / containmentOf walk the hierarchy", () => {
    const g = orgChartGraph();
    expect(childrenOf(g, "team-eng").map((n) => n.id)).toEqual([
      "lead-eng",
      "eng-a",
      "eng-b",
    ]);
    // descendants of the company include people two levels down
    const all = descendantsOf(g, "company").map((n) => n.id);
    expect(all).toContain("team-eng");
    expect(all).toContain("eng-b");
    const { inside, related } = containmentOf(g.nodes);
    expect(inside("eng-a", "company")).toBe(true); // transitive
    expect(inside("company", "eng-a")).toBe(false); // directional
    expect(related("company", "eng-a")).toBe(true);
    expect(related("eng-a", "des-a")).toBe(false); // cousins are unrelated
  });

  test("org-chart demo obeys the node-size law", () => {
    for (const n of orgChartGraph().nodes) {
      expect(snapSizeRadix(n.w, 8)).toBe(n.w);
      expect(snapSizeRadix(nodeHeight(n), 8)).toBe(nodeHeight(n));
    }
  });

  test("teams absorb their people; the company frame stays expanded", () => {
    const g = orgChartGraph();
    // people (h=128) unreadable at k=0.4 (51px < 56); team frames (h=512)
    // still very readable (205px) — each team becomes ONE block named by
    // the team, and the company keeps rendering as a frame
    const rg = buildRenderGraph(g, 0.4);
    const titles = rg.pseudo.map((p) => p.title).sort();
    expect(titles).toContain("Engineering");
    expect(titles).toContain("Design");
    expect(rg.nodes.map((n) => n.id)).toContain("company");
    // the Engineering block holds the container AND its people
    const eng = rg.pseudo.find((p) => p.title === "Engineering")!;
    expect(eng.members.map((m) => m.id).sort()).toEqual(
      ["eng-a", "eng-b", "lead-eng", "team-eng"].sort(),
    );
  });

  test("zoomed far out, the company absorbs everything into one block", () => {
    const g = orgChartGraph();
    // team frames (h=512) unreadable at k=0.05 (26px < 56)
    const rg = buildRenderGraph(g, 0.05);
    expect(rg.pseudo.length).toBe(1);
    expect(rg.pseudo[0]!.title).toBe("Acme Inc.");
    expect(rg.nodes.length).toBe(0);
  });

  test("absorbed sibling blocks hold their level while frames are readable", () => {
    // two root-scope containers close enough that proximity WOULD merge
    // them (48wu gap → 19.2px at k=0.4 < clusterGapPx 24). Their kids are
    // unreadable (51px < 56) so each container absorbs into its own block,
    // but the frames are still readable (205px) — the two team-level
    // blocks must render, NOT one mega block that skips the middle level.
    const nodes: GraphNode[] = [
      { ...mkNode("c1", 0, 0, 512, 0), h: 512 },
      { ...mkNode("c2", 560, 0, 512, 0), h: 512 },
      { ...mkNode("a1", 32, 64, 128, 0), h: 128, parent: "c1" },
      { ...mkNode("a2", 32, 256, 128, 0), h: 128, parent: "c1" },
      { ...mkNode("b1", 592, 64, 128, 0), h: 128, parent: "c2" },
      { ...mkNode("b2", 592, 256, 128, 0), h: 128, parent: "c2" },
    ];
    const rg = buildRenderGraph({ nodes, edges: [] }, 0.4);
    expect(rg.pseudo.map((p) => p.title).sort()).toEqual(["c1", "c2"]);
    // control: at a scale where the frames themselves are unreadable
    // (512*0.05=25.6px < 56) the blocks are free to merge onward
    const far = buildRenderGraph({ nodes, edges: [] }, 0.05);
    expect(far.pseudo.length).toBe(1);
  });

  test("a block that swallowed outsiders must not wear a container's name", () => {
    // container c (frame unreadable at k=0.3 → free to merge) + its kid,
    // plus a loose outsider right next to it: all three end up in ONE
    // cluster, so the block is NOT purely c's subtree — count title, not "c"
    const nodes: GraphNode[] = [
      { ...mkNode("c", 0, 0, 200, 0), h: 160 },
      { ...mkNode("k1", 8, 48, 128, 0), h: 68, parent: "c" },
      { ...mkNode("o", 220, 0, 200, 0), h: 68 },
    ];
    const rg = buildRenderGraph({ nodes, edges: [] }, 0.3);
    expect(rg.pseudo.length).toBe(1);
    const p = rg.pseudo[0]!;
    expect(p.members.length).toBe(3);
    expect(p.title).not.toBe("c");
    expect(p.title).toMatch(/\+2$/);
  });

  test("containment is a merge barrier: cousins never merge across teams", () => {
    // a and b sit 8 world units apart (4px at k=0.5) but belong to
    // DIFFERENT containers; each container also holds a big readable
    // sibling so neither container absorbs. Without the barrier the pair
    // would proximity-merge instantly.
    const nodes: GraphNode[] = [
      { ...mkNode("c1", 0, 0, 512, 0), h: 512 },
      { ...mkNode("c2", 5000, 0, 512, 0), h: 512 },
      { ...mkNode("a2", 64, 64, 128, 0), h: 256, parent: "c1" },
      { ...mkNode("b2", 5064, 64, 128, 0), h: 256, parent: "c2" },
      { ...mkNode("a", 2000, 600, 128, 1), parent: "c1" },
      { ...mkNode("b", 2136, 600, 128, 1), parent: "c2" },
    ];
    const rg = buildRenderGraph({ nodes, edges: [] }, 0.5);
    for (const p of rg.pseudo)
      expect(p.members.map((m) => m.id).sort()).not.toEqual(["a", "b"]);
    // control: strip the containment and the same geometry merges
    const flat = nodes.map((n) => ({ ...n, parent: undefined }));
    const free = buildRenderGraph({ nodes: flat, edges: [] }, 0.5);
    expect(
      free.pseudo.some((p) =>
        ["a", "b"].every((id) => p.members.some((m) => m.id === id)),
      ),
    ).toBe(true);
  });
});

describe("open kinds & categories", () => {
  test("built-ins keep their palette; unknown names get stable colors", () => {
    expect(kindColor("audio")).toBe(KIND_COLOR.audio!);
    const c = kindColor("report");
    expect(c).toMatch(/^#[0-9a-f]{6}$/);
    expect(kindColor("report")).toBe(c); // deterministic
    expect(categoryColor("team")).toMatch(/^#[0-9a-f]{6}$/);
    expect(categoryColor("team")).not.toBe(categoryColor("member"));
  });
});

describe("panels: drag snap + boundary dissolution", () => {
  const rect = (id: string, x: number, y: number, w = 180, h = 100): PanelRect => ({
    panel: { id, title: id, items: [] } as Panel,
    x,
    y,
    w,
    h,
    itemsY: y + PANEL.headerH + PANEL.pad,
  });

  test("panelSnap: viewport margin, edge alignment and flush contact", () => {
    const size = { width: 800, height: 600 };
    // near the left margin → snaps onto it
    expect(panelSnap(9, 300, 180, 100, [], size).x).toBe(PANEL.margin);
    // beyond the threshold → untouched
    expect(panelSnap(40, 300, 180, 100, [], size)).toEqual({ x: 40, y: 300 });
    const o = rect("o", 200, 200);
    // dropping just below another panel → flush below + left edges align
    const snapped = panelSnap(195, 296, 180, 100, [o], size);
    expect(snapped).toEqual({ x: 200, y: 300 });
    // flush against the right side
    expect(panelSnap(385, 210, 180, 100, [o], size).x).toBe(380);
    // far away on the orthogonal axis → panel candidates don't apply
    expect(panelSnap(195, 500, 180, 100, [o], size).x).toBe(195);
  });

  test("panelCoverage: flush panels dissolve their shared border", () => {
    const a = rect("a", 100, 100, 180, 100);
    const b = rect("b", 100, 200, 180, 80); // flush below a
    const cov = panelCoverage([a, b]);
    expect(cov.get("a")!.bottom).toEqual([{ from: 100, to: 280 }]);
    expect(cov.get("b")!.top).toEqual([{ from: 100, to: 280 }]);
    // separated panels share nothing
    expect(panelCoverage([a, rect("c", 100, 320)]).size).toBe(0);
  });
});

describe("content scale", () => {
  const node = (scale?: number): GraphNode => ({
    id: "n",
    title: "N",
    category: "model",
    x: 0,
    y: 0,
    w: 256,
    scale,
    inputs: [{ id: "a", label: "a", kind: "text" }],
    outputs: [],
    fields: [["k", "v"]],
    bodyRows: 2,
  });

  test("defaults to 1 and rejects degenerate values", () => {
    expect(contentScale(node())).toBe(1);
    expect(contentScale(node(0))).toBe(1);
    expect(contentScale(node(-2))).toBe(1);
    expect(contentScale(node(2))).toBe(2);
  });

  test("every interior metric rides the scale", () => {
    const one = node();
    const two = node(2);
    expect(nodeMinHeight(two)).toBe(2 * nodeMinHeight(one));
    expect(nodeMinWidth(two)).toBe(2 * nodeMinWidth(one));
    // port rows and the live-body region scale about the node's origin
    expect(inputPortPos(two, 0)[1]).toBe(2 * inputPortPos(one, 0)[1]);
    const b1 = bodyRect(one)!;
    const b2 = bodyRect(two)!;
    expect(b2.x).toBe(2 * b1.x);
    expect(b2.h).toBe(2 * b1.h);
  });

  test("setting scale ALONE does not resize the box (a host footgun)", () => {
    // consumers reach for `n.scale = 2` on a fresh node; the box keeps its
    // width while the type doubles, and the height silently snaps up to the
    // new minimum. Documented on GraphNode.scale — pinned here.
    const base = node();
    base.h = 192;
    const baseRatio = base.w / nodeHeight(base);

    const lone = node(2);
    lone.h = 192;
    expect(lone.w).toBe(256); // width untouched, though the type doubled
    expect(nodeHeight(lone)).toBeGreaterThan(192); // min-height overrode h
    // the box reshapes: how far depends on the node's row count, but it
    // always drifts away from the ratio the author declared
    expect(lone.w / nodeHeight(lone)).toBeLessThan(baseRatio);

    // moving all three together is what magnifies faithfully
    const whole = node();
    whole.h = 192;
    const ratio = whole.w / nodeHeight(whole);
    const s = 2;
    whole.w *= s;
    whole.h = nodeHeight(whole) * s; // height read BEFORE scale is assigned
    whole.scale = s;
    expect(whole.w / nodeHeight(whole)).toBeCloseTo(ratio, 10);
    expect(nodeHeight(whole)).toBe(384);
  });

  test("rescaling by f preserves the aspect ratio and the min-height law", () => {
    const base = node();
    base.h = 192;
    const ratio = base.w / nodeHeight(base);
    for (const f of [0.5, 1.5, 2, 4]) {
      const scaled = node(f);
      scaled.w = base.w * f;
      scaled.h = nodeHeight(base) * f;
      expect(scaled.w / nodeHeight(scaled)).toBeCloseTo(ratio, 10);
      expect(nodeHeight(scaled)).toBeGreaterThanOrEqual(nodeMinHeight(scaled));
      expect(nodeHeight(scaled)).toBeCloseTo(nodeHeight(base) * f, 10);
    }
  });
});

describe("corner-grip gestures (resize ⇄ rescale)", () => {
  const RADIX = DEFAULT_RULE.radix;
  const node = (): GraphNode => ({
    id: "n",
    title: "N",
    category: "model",
    x: 0,
    y: 0,
    w: 256,
    h: 192,
    inputs: [],
    outputs: [],
    fields: [["k", "v"]],
  });
  /** apply a gesture result the way the drag handler does */
  const apply = (n: GraphNode, s: { w: number; h: number; scale: number }) => {
    n.w = s.w;
    n.h = s.h;
    n.scale = s.scale;
  };
  const corner = (n: GraphNode): [number, number] => [
    n.x + n.w,
    n.y + nodeHeight(n),
  ];

  test("resize reflows: footprint grows, content scale untouched", () => {
    const n = node();
    const r = gripResize(n, 512, 384, [n], RADIX);
    expect(r.scale).toBe(1);
    expect(r.w).toBeGreaterThan(256);
  });

  test("rescale preserves the aspect ratio", () => {
    const n = node();
    const ratio = n.w / nodeHeight(n);
    const r = gripRescale(n, gripBase(n), 520, 390, [n], RADIX);
    expect(r.w / r.h).toBeCloseTo(ratio, 10);
    expect(r.scale).toBeCloseTo(r.w / 256, 10);
  });

  test("a rebase is a no-op: rescaling to the current corner moves nothing", () => {
    // THE no-jump property — toggling shift rebases, and until the cursor
    // moves the projected factor is exactly 1
    const n = node();
    apply(n, gripResize(n, 500, 300, [n], RADIX)); // some earlier resize
    const base = gripBase(n);
    const r = gripRescale(n, base, ...corner(n), [n], RADIX);
    expect(r.w).toBeCloseTo(base.w, 10);
    expect(r.h).toBeCloseTo(base.h, 10);
    expect(r.scale).toBeCloseTo(base.scale, 10);
  });

  test("resize after a rescale keeps the magnified scale", () => {
    const n = node();
    apply(n, gripRescale(n, gripBase(n), 512, 384, [n], RADIX));
    const scaled = contentScale(n);
    expect(scaled).toBeGreaterThan(1);
    apply(n, gripResize(n, n.x + n.w + 200, n.y + nodeHeight(n), [n], RADIX));
    expect(contentScale(n)).toBe(scaled); // type stayed magnified
  });

  test("ratchet: tapping shift on/off/on compounds without releasing", () => {
    const n = node();
    let scale = 1;
    for (let round = 0; round < 3; round++) {
      // shift ON: rebase, then drag the corner outward. Each round rescales
      // the node the PREVIOUS round left behind — that is the ratchet.
      const base = gripBase(n);
      const [cx, cy] = corner(n);
      apply(n, gripRescale(n, base, cx + 120, cy + 90, [n], RADIX));
      expect(contentScale(n)).toBeGreaterThan(scale); // grew from where it was
      // rescale preserves the ratio it INHERITED, whatever resize left
      expect(n.w / nodeHeight(n)).toBeCloseTo(base.w / base.h, 8);
      scale = contentScale(n);
      // shift OFF: resize onward at that scale. Reflowing may change the
      // ratio — that is exactly what resize is for — then loop back on.
      apply(n, gripResize(n, n.x + n.w + 8, n.y + nodeHeight(n), [n], RADIX));
      expect(contentScale(n)).toBe(scale);
    }
    expect(scale).toBeGreaterThan(2); // three taps drove it well past 2x
  });

  test("rescale stays inside the magnification band", () => {
    const big = node();
    apply(big, gripRescale(big, gripBase(big), 1e6, 1e6, [big], RADIX));
    expect(contentScale(big)).toBe(MAX_SCALE);
    const small = node();
    apply(small, gripRescale(small, gripBase(small), -50, -50, [small], RADIX));
    expect(contentScale(small)).toBe(MIN_SCALE);
  });

  test("a neighbor stops a rescale without breaking the ratio", () => {
    const n = node();
    const ratio = n.w / nodeHeight(n);
    const right = { ...node(), id: "r", x: 320 };
    const r = gripRescale(n, gripBase(n), 900, 700, [n, right], RADIX);
    expect(r.w).toBeLessThanOrEqual(320); // stopped at the neighbor
    expect(r.w / r.h).toBeCloseTo(ratio, 10);
  });
});

describe("size law: which layer do the two axes agree on?", () => {
  test("per-axis: a tall axis promotes alone (2 × 9 → 2 × 16)", () => {
    // 9 grids exceeds radix 8, so height re-layers to 2 grids of step 8
    expect(snapNodeSize(2, 9, 8, "per-axis")).toEqual({ w: 2, h: 16 });
    expect(snapNodeSize(100, 900, 8, "per-axis")).toEqual({ w: 128, h: 1024 });
  });

  test("finest-axis: the shorter axis names the cell (2 × 9 stays 2 × 9)", () => {
    // width lives on step 1, so height counts 9 of those — past radix, and
    // that is the point: one node, one cell size
    expect(snapNodeSize(2, 9, 8, "finest-axis")).toEqual({ w: 2, h: 9 });
    expect(snapNodeSize(2, 9.5, 8, "finest-axis")).toEqual({ w: 2, h: 10 });
    expect(snapNodeSize(100, 900, 8, "finest-axis")).toEqual({ w: 128, h: 960 });
  });

  test("the laws agree whenever both axes already share a layer", () => {
    for (const [w, h] of [
      [64, 512],
      [3, 40],
      [200, 200],
    ] as const) {
      expect(snapNodeSize(w, h, 8, "per-axis")).toEqual(
        snapNodeSize(w, h, 8, "finest-axis"),
      );
      expect(snapNodeSize(w, h, 8, "sibling")).toEqual(
        snapNodeSize(w, h, 8, "per-axis"),
      );
    }
  });

  test("sibling is the default, and the default-arg path honors it", () => {
    expect(DEFAULT_RULE.sizeLaw).toBe("sibling");
    // omitting the law must match asking for sibling explicitly
    expect(snapNodeSize(2, 9, 4)).toEqual(snapNodeSize(2, 9, 4, "sibling"));
    expect(snapNodeSize(2, 9, 8)).toEqual({ w: 2, h: 9 });
  });

  test("sibling: the long axis drops exactly ONE layer toward the short one", () => {
    // taku's radix-4 cases. 9 needs layer 16, descends to 4 → 3 cells = 12
    // under depth 0; sibling lets it drop once more, to layer 1 → 9.
    expect(snapNodeSize(2, 9, 4, "per-axis")).toEqual({ w: 2, h: 12 });
    expect(snapNodeSize(2, 9, 4, "sibling")).toEqual({ w: 2, h: 9 });
    // 513 needs layer 1024 (4^5); depth 0 descends to 256 → 3 cells = 768
    expect(snapNodeSize(2, 513, 4, "per-axis")).toEqual({ w: 2, h: 768 });
    // sibling drops once more, to layer 64 → 9 cells = 576
    expect(snapNodeSize(2, 513, 4, "sibling")).toEqual({ w: 2, h: 576 });
    // and finest-axis drops all the way to the width's own layer
    expect(snapNodeSize(2, 513, 4, "finest-axis")).toEqual({ w: 2, h: 513 });
  });

  test("depth is monotone: deeper never snaps a size further up", () => {
    for (let w = 1; w < 40; w += 3)
      for (let h = 1; h < 600; h += 37) {
        const a = snapNodeSize(w, h, 4, "per-axis");
        const b = snapNodeSize(w, h, 4, "sibling");
        const c = snapNodeSize(w, h, 4, "finest-axis");
        expect(b.h).toBeLessThanOrEqual(a.h);
        expect(c.h).toBeLessThanOrEqual(b.h);
        expect(b.w).toBeLessThanOrEqual(a.w);
        expect(c.w).toBeLessThanOrEqual(b.w);
      }
  });

  test("every law only ever snaps UP, never below the requested size", () => {
    for (const law of ["per-axis", "sibling", "finest-axis"] as const)
      for (let w = 1; w < 90; w += 7)
        for (let h = 1; h < 300; h += 13) {
          const s = snapNodeSize(w, h, 8, law);
          expect(s.w).toBeGreaterThanOrEqual(w);
          expect(s.h).toBeGreaterThanOrEqual(h);
        }
  });
});
