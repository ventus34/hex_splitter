import FrameGenerator, { frameOptions } from './frame-generator.js';
import HexMath from './hex-math.js';
import { getSideOutwardNormal } from './corner-seams.js';
import { ccw, inwardDistance, Mesh, prism, rectangle, rounded } from './mesh.js';
import { bedRotation, framePlan } from './print-geometry.js';
import { cellKey } from './grid-topology.js';

export const SAMPLE_CLEARANCES = [0.1, 0.2, 0.3, 0.4, 0.5];
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midway = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const toward = (a, b, mm) => {
    const ratio = mm / distance(a, b);
    return { x: rounded(a.x + (b.x - a.x) * ratio), y: rounded(a.y + (b.y - a.y) * ratio) };
};

function clearanceCorner(cell, grid) {
    const settings = frameOptions(grid.config);
    const { innerVerticesMm } = FrameGenerator.getFrameVerticesMm(cell, grid, settings.width, 0);
    if (innerVerticesMm.length < 3) return null;
    let best;
    for (let i = 0; i < innerVerticesMm.length; i++) {
        const corner = innerVerticesMm[i];
        const prev = innerVerticesMm.at(i - 1), next = innerVerticesMm[(i + 1) % innerVerticesMm.length];
        const length = Math.min(distance(corner, prev), distance(corner, next)) * 0.65;
        if (!best || length > best.length) best = { corner, prev, next, length };
    }
    const { corner, prev, next } = best;
    const length = Math.min(12, best.length);
    if (length < 3) return null;
    const polygon = ccw([corner, toward(corner, prev, length), toward(corner, next, length)].map(({ x, y }) => ({
        x: rounded(x - corner.x), y: rounded(corner.y - y)
    })));
    if (polygon.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return null;
    return { polygon, height: Math.min(settings.height, 5), width: Math.max(2, settings.width) };
}

export function clearanceReference(cell, grid) {
    const reference = clearanceCorner(cell, grid);
    return reference && prism('clearance_reference', reference.polygon, reference.height);
}

/** Match the frame's perpendicular clearance on both sides of the selected corner. */
export function clearanceCoupon(cell, grid, clearance) {
    const reference = clearanceCorner(cell, grid);
    const n = Math.round(clearance * 10);
    if (!reference || n < 1 || n > 5) return null;
    const { polygon, width, height } = reference;
    // The third side limits travel, letting one nominal insert distinguish all five openings.
    const offset = amount => HexMath.getOffsetPolygonVertices(polygon, polygon.map(() => amount));
    const inner = offset(clearance * Math.sqrt(3) / 2);
    const outer = offset(width);
    if (inner.length !== 3 || outer.length !== 3) return null;
    const [a, b] = polygon.slice(1);
    const length = distance(a, b);
    const normal = { x: (b.y - a.y) / length, y: (a.x - b.x) / length };
    const dots = Array.from({ length: n }, (_, index) => {
        const mark = toward(a, b, length * (index + 1) / (n + 1));
        const center = { x: mark.x + normal.x * width / 2, y: mark.y + normal.y * width / 2 };
        const radius = Math.min(0.35, length / (3.4 * (n + 1)));
        return Array.from({ length: 10 }, (_, j) => {
            const angle = j * 2 * Math.PI / 10;
            return { x: rounded(center.x + radius * Math.cos(angle)), y: rounded(center.y + radius * Math.sin(angle)) };
        });
    });
    if (dots.some(dot => dot.some(point => inwardDistance(outer, point) <= 0 ||
        inwardDistance(inner, point) >= 0))) return null;
    const mesh = new Mesh(`clearance_${clearance.toFixed(1)}mm_${n}dots`);
    mesh.cap(outer, [inner], 0, false);
    mesh.walls(outer, 0, height);
    mesh.walls(inner, 0, height, true);
    mesh.cap(outer, [inner, ...dots], height, true);
    for (const dot of dots) {
        mesh.walls(dot, height - 0.4, height, true);
        mesh.cap(dot, [], height - 0.4, true);
    }
    return mesh;
}

function facingEdges(vertices, normal, direction) {
    const tangent = { x: -normal.y, y: normal.x };
    const dot = (p, axis) => p.x * axis.x + p.y * axis.y;
    const outside = Math.max(...vertices.map(point => direction * dot(point, normal)));
    return vertices.flatMap((a, i) => {
        const b = vertices[(i + 1) % vertices.length];
        if ([a, b].some(point => Math.abs(direction * dot(point, normal) - outside) > 1e-4)) return [];
        return [{ plane: direction * outside, min: Math.min(dot(a, tangent), dot(b, tangent)),
            max: Math.max(dot(a, tangent), dot(b, tangent)) }];
    });
}

function bridgePosition(a, b, normal, width, pad) {
    const tangent = { x: -normal.y, y: normal.x };
    for (const edge of facingEdges(a.outerVerticesMm, normal, 1)) {
        for (const opposite of facingEdges(b.outerVerticesMm, normal, -1)) {
            const low = Math.max(edge.min, opposite.min) + width / 2 + 0.6;
            const high = Math.min(edge.max, opposite.max) - width / 2 - 0.6;
            if (low > high || edge.plane - opposite.plane > 1e-4) continue;
            for (const at of [(low + high) / 2, low, high]) {
                if (!fitsPad(a, edge.plane - pad / 2 - 0.4, at, width, pad, normal, tangent) ||
                    !fitsPad(b, opposite.plane + pad / 2 + 0.4, at, width, pad, normal, tangent)) continue;
                const plane = (edge.plane + opposite.plane) / 2;
                return { length: opposite.plane - edge.plane + 2 * (pad + 0.4),
                    center: { x: plane * normal.x + at * tangent.x, y: plane * normal.y + at * tangent.y } };
            }
        }
    }
    return null;
}

function fitsPad(frame, along, cross, width, length, normal, tangent) {
    const local = rectangle(along, cross, length, width).map(point => ({
        x: normal.x * point.x + tangent.x * point.y - frame.center.x,
        y: frame.center.y - normal.y * point.x - tangent.y * point.y
    }));
    if (!local.every(point => inwardDistance(frame.outer, point) > 0.1)) return false;
    const at = midway(local[0], local[2]);
    const radius = Math.hypot(length, width) / 2;
    return frame.holes.every(({ polygon }) => {
        const bounds = HexMath.getPolygonBounds(polygon);
        const middle = { x: bounds.minX + bounds.width / 2, y: bounds.minY + bounds.height / 2 };
        return distance(at, middle) > radius + Math.hypot(bounds.width, bounds.height) / 2 + 0.25;
    });
}

export function mountingAccessories(grid, { width = 8, thickness = 2, pad = 4 } = {}) {
    const byCell = new Map(), considered = new Set();
    const bridges = [], skipped = [];
    const plan = framePlan(grid);
    for (const item of plan.parts) {
        const key = cellKey(item.cell.q, item.cell.r);
        if (!byCell.has(key)) byCell.set(key, []);
        if (item.frame && !item.frame.error && item.frame.type !== 'outline') byCell.get(key).push(item.frame);
    }
    for (const cell of grid.getActiveCells()) {
        const a = cellKey(cell.q, cell.r);
        for (const { cell: neighbor, side } of grid.getActiveNeighbors(cell)) {
            const b = cellKey(neighbor.q, neighbor.r);
            const pair = [a, b].sort().join('/');
            if (considered.has(pair)) continue;
            considered.add(pair);
            const normal = getSideOutwardNormal(side, grid.config.orientation);
            let bridged = false;
            for (const first of byCell.get(a) ?? []) {
                for (const second of byCell.get(b) ?? []) {
                    const joint = bridgePosition(first, second, normal, width, pad);
                    if (!joint || (grid.config.bedVerify &&
                        bedRotation({ width: joint.length, height: width }, grid.config.bedX, grid.config.bedY) === null)) continue;
                    const name = `bridge_${first.label}_${second.label}`;
                    bridges.push({ name, a: first.label, b: second.label, ...joint,
                        angle: Math.atan2(normal.y, normal.x) * 180 / Math.PI,
                        mesh: prism(name, rectangle(0, 0, joint.length, width), thickness) });
                    bridged = true;
                }
            }
            if (!bridged) skipped.push([cell.label, neighbor.label]);
        }
    }
    const gap = grid.config.gap;
    const spacer = gap > 0 ? prism(`spacer_${gap}mm`, rectangle(0, 0, gap, 14), thickness) : null;
    return { plan, bridges, skipped, spacer };
}
