import earcut from '../vendor/earcut.js';

export const rounded = value => Math.round(value * 1e6) / 1e6 || 0;
const pointAt = (point, z) => ({ ...point, z });
const keyOf = ({ x, y, z }) => [rounded(x), rounded(y), rounded(z)].join(',');
export const cross2 = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
export const polygonArea = polygon => polygon.reduce((sum, a, i) => {
    const b = polygon[(i + 1) % polygon.length];
    return sum + a.x * b.y - a.y * b.x;
}, 0) / 2;

export function ccw(polygon) {
    return polygonArea(polygon) < 0 ? [...polygon].reverse() : polygon;
}

export function inwardDistance(polygon, point) {
    return Math.min(...polygon.map((a, i) => {
        const b = polygon[(i + 1) % polygon.length];
        return cross2(a, b, point) / Math.hypot(b.x - a.x, b.y - a.y);
    }));
}

export function rectangle(x, y, width, height) {
    return [
        { x: x - width / 2, y: y - height / 2 }, { x: x + width / 2, y: y - height / 2 },
        { x: x + width / 2, y: y + height / 2 }, { x: x - width / 2, y: y + height / 2 }
    ];
}

function normal([a, b, c]) {
    const u = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    const v = { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z };
    const x = u.y * v.z - u.z * v.y;
    const y = u.z * v.x - u.x * v.z;
    const z = u.x * v.y - u.y * v.x;
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
}

export class Mesh {
    constructor(name) {
        this.name = name;
        this.triangles = [];
    }

    face(a, b, c) { this.triangles.push([a, b, c]); }

    quad(a, b, c, d) {
        this.face(a, b, c);
        this.face(a, c, d);
    }

    walls(polygon, low, high, inner = false) {
        polygon.forEach((a, i) => {
            const b = polygon[(i + 1) % polygon.length];
            const [p, q] = inner ? [b, a] : [a, b];
            this.quad(pointAt(p, low), pointAt(q, low), pointAt(q, high), pointAt(p, high));
        });
    }

    cap(outer, holes, z, up) {
        const vertices = [...outer];
        const offsets = [];
        for (const hole of holes) {
            offsets.push(vertices.length);
            vertices.push(...hole);
        }
        const indices = earcut(vertices.flatMap(({ x, y }) => [x, y]), offsets);
        const points = vertices.map(point => pointAt(point, z));
        const faces = [];
        for (let i = 0; i < indices.length; i += 3) {
            const [a, b, c] = indices.slice(i, i + 3).map(index => points[index]);
            if (Math.abs(cross2(a, b, c)) < 1e-10) continue;
            faces.push((cross2(a, b, c) > 0) === up ? [a, b, c] : [a, c, b]);
        }

        if (holes.length > 1) {
            // Earcut can merge collinear bridge edges between holes. Split such
            // cap edges at the vertices used by the walls to avoid T-junctions.
            const edges = new Map();
            for (const face of faces) face.forEach((a, i) => {
                const b = face[(i + 1) % 3];
                const key = [keyOf(a), keyOf(b)].sort().join('/');
                edges.set(key, (edges.get(key) ?? 0) + 1);
            });
            for (const face of faces) {
                const loop = face.flatMap((a, i) => {
                    const b = face[(i + 1) % 3];
                    if (edges.get([keyOf(a), keyOf(b)].sort().join('/')) === 2) return [a];
                    const length = Math.hypot(b.x - a.x, b.y - a.y);
                    const cuts = [];
                    for (const point of points) {
                        if (Math.abs(cross2(a, b, point)) > length * 1e-8) continue;
                        const t = ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / (length * length);
                        if (t > 1e-8 && t < 1 - 1e-8) cuts.push({ point, t });
                    }
                    return [a, ...cuts.sort((p, q) => p.t - q.t).map(cut => cut.point)];
                });
                if (loop.length === 3) this.face(...face);
                else {
                    const center = {
                        x: rounded((face[0].x + face[1].x + face[2].x) / 3),
                        y: rounded((face[0].y + face[1].y + face[2].y) / 3), z
                    };
                    loop.forEach((a, i) => this.face(a, loop[(i + 1) % loop.length], center));
                }
            }
        } else {
            for (const face of faces) this.face(...face);
        }
    }

    stl() {
        const lines = [`solid ${this.name}\n`];
        for (const triangle of this.triangles) {
            lines.push(`  facet normal ${normal(triangle).map(value => value.toFixed(6)).join(' ')}\n    outer loop\n`);
            for (const point of triangle) {
                lines.push(`      vertex ${keyOf(point).split(',').map(value => Number(value).toFixed(6)).join(' ')}\n`);
            }
            lines.push('    endloop\n  endfacet\n');
        }
        lines.push(`endsolid ${this.name}\n`);
        return lines.join('');
    }

    indexed() {
        const vertices = [];
        const indices = new Map();
        const triangles = this.triangles.map(triangle => triangle.map(point => {
            const key = keyOf(point);
            if (!indices.has(key)) {
                indices.set(key, vertices.length);
                vertices.push([rounded(point.x), rounded(point.y), rounded(point.z)]);
            }
            return indices.get(key);
        }));
        return { vertices, triangles };
    }
}

export function prism(name, polygon, height) {
    const mesh = new Mesh(name);
    mesh.cap(polygon, [], 0, false);
    mesh.cap(polygon, [], height, true);
    mesh.walls(polygon, 0, height);
    return mesh;
}
