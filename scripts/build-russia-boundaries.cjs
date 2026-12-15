const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { projectPlace } = require("../server/place-projection");

const sourceHash = "1a1f30ccaaf4cc9c4bde34266f0b8cbb955d3a4cf254b756912255f2ec7c75b6";
const tolerance = 0.3;
// This line runs offshore from southern Kamchatka and has no land boundary.
const offshoreLineId = 1746711673;

function distanceSquared(point, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared
    ? Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared))
    : 0;
  return (point.x - start.x - fraction * dx) ** 2 + (point.y - start.y - fraction * dy) ** 2;
}

function simplify(points) {
  const keep = new Set([0, points.length - 1]);
  const pending = [[0, points.length - 1]];
  while (pending.length) {
    const [first, last] = pending.pop();
    let furthest = -1;
    let limit = tolerance ** 2;
    for (let index = first + 1; index < last; index++) {
      const error = distanceSquared(points[index], points[first], points[last]);
      if (error <= limit) continue;
      limit = error;
      furthest = index;
    }
    if (furthest < 0) continue;
    keep.add(furthest);
    pending.push([first, furthest], [furthest, last]);
  }
  return points.filter((_, index) => keep.has(index));
}

function buildChains(lines) {
  const nodes = new Map();
  const edges = new Map();
  let duplicateSegments = 0;
  function nodeFor(point) {
    const key = `${point.x},${point.y}`;
    if (!nodes.has(key)) nodes.set(key, { point, key, edges: [] });
    return nodes.get(key);
  }
  for (const points of lines) {
    for (let index = 1; index < points.length; index++) {
      const start = nodeFor(points[index - 1]);
      const end = nodeFor(points[index]);
      if (start === end) continue;
      const key = start.key < end.key ? start.key + ";" + end.key : end.key + ";" + start.key;
      if (edges.has(key)) {
        duplicateSegments++;
        continue;
      }
      const edge = { start, end, used: false };
      edges.set(key, edge);
      start.edges.push(edge);
      end.edges.push(edge);
    }
  }
  function walk(start, edge) {
    const points = [start.point];
    let node = start;
    while (edge && !edge.used) {
      edge.used = true;
      node = edge.start === node ? edge.end : edge.start;
      points.push(node.point);
      if (node.edges.length !== 2) break;
      edge = node.edges.find(candidate => !candidate.used);
    }
    return points;
  }
  const chains = [];
  for (const node of nodes.values()) {
    if (node.edges.length === 2) continue;
    for (const edge of node.edges) {
      if (!edge.used) chains.push(walk(node, edge));
    }
  }
  for (const edge of edges.values()) {
    if (!edge.used) chains.push(walk(edge.start, edge));
  }
  return { chains, duplicateSegments };
}

function ringsFromOutline(outline) {
  return [...outline.matchAll(/M([^Z]+)Z/g)].map(([, coordinates]) => {
    const values = coordinates.trim().split(/\s+/).map(Number);
    const points = [];
    for (let index = 0; index < values.length; index += 2) {
      points.push({ x: values[index], y: values[index + 1] });
    }
    return {
      points,
      minX: Math.min(...points.map(point => point.x)),
      maxX: Math.max(...points.map(point => point.x)),
      minY: Math.min(...points.map(point => point.y)),
      maxY: Math.max(...points.map(point => point.y)),
    };
  });
}

function insideOutline(point, rings) {
  let inside = false;
  for (const { points, minX, maxX, minY, maxY } of rings) {
    if (point.x < minX || point.x > maxX || point.y < minY || point.y > maxY) continue;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j];
      const b = points[i];
      if ((a.y > point.y) !== (b.y > point.y) &&
          point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
  }
  return inside;
}

async function main() {
  assert.equal(process.argv.length, 3, "Usage: node scripts/build-russia-boundaries.cjs <Natural Earth GeoJSON>");
  const input = readFileSync(process.argv[2]);
  assert.equal(createHash("sha256").update(input).digest("hex"), sourceHash, "Unexpected Natural Earth release file");
  const features = JSON.parse(input).features.filter(feature => feature.properties.ADM0_A3 === "RUS");
  const { default: outline } = await import("../src/assets/russia-outline.js");
  const rings = ringsFromOutline(outline);
  const projected = [];
  const mismatches = [];
  for (const feature of features) {
    const geographic = feature.geometry.type === "LineString"
      ? [feature.geometry.coordinates]
      : feature.geometry.coordinates;
    const lines = geographic.map(line => line.map(([longitude, latitude]) => projectPlace(latitude, longitude)));
    let outside = 0;
    let farthest = 0;
    for (const point of lines.flat()) {
      if (insideOutline(point, rings)) continue;
      outside++;
      let nearest = Infinity;
      for (const { points } of rings) {
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
          nearest = Math.min(nearest, distanceSquared(point, points[j], points[i]));
        }
      }
      farthest = Math.max(farthest, Math.sqrt(nearest));
    }
    if (outside) mismatches.push({
      regions: [feature.properties.NAME_L, feature.properties.NAME_R], outside, farthest,
    });
    if (feature.properties.ne_id !== offshoreLineId) projected.push(...lines);
  }
  const { chains, duplicateSegments } = buildChains(projected);
  // Simplification can make two short spans identical, so deduplicate again.
  const { chains: simplified, duplicateSegments: mergedSegments } = buildChains(chains.map(simplify));
  const paths = simplified.map(points => "M" + points.map(({ x, y }) => `${x} ${y}`).join(" "));
  const generated = "// Natural Earth v5.1.2 Admin 1 boundary lines, public domain. See README.\n" +
    "// Generated by scripts/build-russia-boundaries.cjs.\nexport default [\n" +
    paths.map(svgPath => "  " + JSON.stringify(svgPath) + ",").join("\n") + '\n].join("");\n';
  writeFileSync(resolve(__dirname, "../src/assets/russia-boundaries.js"), generated);
  console.log(JSON.stringify({
    sourceFeatures: features.length,
    sourceVertices: projected.reduce((sum, line) => sum + line.length, 0),
    duplicateSegments,
    mergedSegments,
    chains: paths.length,
    simplifiedVertices: simplified.reduce((sum, line) => sum + line.length, 0),
    outsideVertices: mismatches.reduce((sum, item) => sum + item.outside, 0),
    mismatches: mismatches.sort((a, b) => b.farthest - a.farthest),
  }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
