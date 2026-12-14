import { inwardDistance, rectangle, rounded } from './mesh.js';
import HexMath from './hex-math.js';

export const FRAME_FEATURE_LIMITS = {
    magnetDiameter: [0, 30], magnetDepth: [0.2, 20], mountDiameter: [0, 20], wireDiameter: [0, 20]
};

const WALL = 0.8;
const ENGRAVING_DEPTH = 0.3;
const FONT = {
    A: '0e11111f111111', B: '1e11111e11111e', C: '0f10101010100f', D: '1e11111111111e',
    E: '1f10101e10101f', F: '1f10101e101010', G: '0f10101711110f', H: '1111111f111111',
    I: '1f04040404041f', J: '0702020212120c', K: '11121418141211', L: '1010101010101f',
    M: '111b1515111111', N: '11191915131311', O: '0e11111111110e', P: '1e11111e101010',
    Q: '0e11111115120d', R: '1e11111e141211', S: '0f10100e01011e', T: '1f040404040404',
    U: '1111111111110e', V: '11111111110a04', W: '11111115151b11', X: '11110a040a1111',
    Y: '11110a04040404', Z: '1f01020408101f', 0: '0e11131519110e', 1: '040c040404040e',
    2: '0e11010204081f', 3: '1e01010601011e', 4: '02060a121f0202', 5: '1f101e0101110e',
    6: '0608101e11110e', 7: '1f010204080808', 8: '0e11110e11110e', 9: '0e11110f01020c',
    '-': '0000001f000000', _: '0000000000001f', '.': '00000000000606'
};

function circle(x, y, radius) {
    return Array.from({ length: 32 }, (_, i) => {
        const angle = 2 * Math.PI * i / 32;
        return { x: rounded(x + radius * Math.cos(angle)), y: rounded(y + radius * Math.sin(angle)) };
    });
}

function engraving(label, center) {
    const characters = [...label.toUpperCase()].map(character => FONT[character] ?? FONT['-']);
    const dots = [];
    characters.forEach((code, index) => {
        for (let row = 0; row < 7; row++) {
            const bits = Number.parseInt(code.slice(row * 2, row * 2 + 2), 16);
            for (let column = 0; column < 5; column++) {
                if (!(bits & (1 << (4 - column)))) continue;
                // Mirror X so the lettering reads correctly from the underside.
                const x = center.x - (index * 6 + column - (characters.length * 6 - 2) / 2) * 0.75;
                const y = center.y + (3 - row) * 0.75;
                dots.push(rectangle(x, y, 0.5, 0.5));
            }
        }
    });
    return dots;
}

export function planFrameFeatures(label, polygon, floor, options) {
    const specs = [
        { name: 'magnet', diameter: options.magnetDiameter, depth: options.magnetDepth ?? 2, through: false },
        { name: 'mount', diameter: options.mountDiameter, depth: floor, through: true },
        { name: 'wire', diameter: options.wireDiameter, depth: floor, through: true }
    ].filter(spec => spec.diameter > 0).sort((a, b) => b.diameter - a.diameter);
    if (!specs.length && !options.engrave) return { holes: [] };
    if (specs.some(spec => spec.diameter < 0.5)) return { error: 'frame_feature_min_size' };
    const bounds = HexMath.getPolygonBounds(polygon);
    const center = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 };
    const holes = [];
    const occupied = [];
    if (options.engrave) {
        const dots = engraving(label, center);
        if (floor - ENGRAVING_DEPTH < 0.4 ||
            dots.some(dot => dot.some(point => inwardDistance(polygon, point) < WALL))) {
            return { error: 'frame_label_space' };
        }
        for (const dot of dots) {
            holes.push({ polygon: dot, depth: ENGRAVING_DEPTH, through: false });
            occupied.push({ x: (dot[0].x + dot[2].x) / 2, y: (dot[0].y + dot[2].y) / 2, radius: Math.SQRT2 / 4 });
        }
    }

    const positions = [center];
    for (const scale of [0.24, 0.38, 0.12]) {
        for (let i = 0; i < 16; i++) {
            const angle = i * Math.PI / 8;
            positions.push({
                x: rounded(center.x + Math.cos(angle) * bounds.width * scale),
                y: rounded(center.y + Math.sin(angle) * bounds.height * scale)
            });
        }
    }
    for (const { name, diameter, depth, through } of specs) {
        if (!through && floor - depth < WALL - 1e-8) return { error: 'frame_magnet_depth' };
        const radius = diameter / 2;
        const point = positions.find(point => inwardDistance(polygon, point) >= radius + WALL &&
            occupied.every(other => Math.hypot(point.x - other.x, point.y - other.y) >= radius + other.radius + WALL));
        if (!point) return { error: `frame_${name}_space` };
        holes.push({ polygon: circle(point.x, point.y, radius), depth, through });
        occupied.push({ ...point, radius });
    }
    return { holes };
}
