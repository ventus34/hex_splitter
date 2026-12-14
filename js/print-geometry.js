import HexMath from './hex-math.js';
import FrameGenerator, { frameOptions } from './frame-generator.js';
import { expandCellParts } from './corner-seams.js';
import { rounded } from './mesh.js';

export function bedRotation({ width, height }, bedX, bedY, margin = 0) {
    const x = bedX - 2 * margin, y = bedY - 2 * margin;
    if (!(x > 0 && y > 0 && width > 0 && height > 0)) return null;
    const fits = (w, h) => w <= x + 1e-6 && h <= y + 1e-6;
    if (fits(width, height)) return 0;
    return fits(height, width) ? 90 : null;
}

export function wallParts(grid) {
    return grid.getActiveCells().sort((a, b) => a.row - b.row || a.col - b.col)
        .flatMap(cell => expandCellParts(cell, grid.config).map(part => ({
            cell, part, polygon: HexMath.getCellVertices(part, grid.config)
        })));
}

export function wallDimensions(parts) {
    const tiles = parts.flatMap(item => item.polygon);
    const frames = parts.flatMap(item => item.frame?.outerVerticesMm ?? []);
    return { tiles: HexMath.getPolygonBounds(tiles), wall: HexMath.getPolygonBounds([...tiles, ...frames]) };
}

function polygonKey(polygon) {
    const vertices = polygon.map(({ x, y }) => `${rounded(x)},${rounded(y)}`);
    const first = vertices.indexOf(vertices.reduce((min, point) => point < min ? point : min));
    return [...vertices.slice(first), ...vertices.slice(0, first)].join(';');
}

function frameKey({ type, height, floor, outer, inner, holes }) {
    const slices = holes.map(hole => [hole.depth, hole.through, polygonKey(hole.polygon)].join(':')).sort();
    return JSON.stringify([type, height, floor, polygonKey(outer), type === 'backing' ? '' : polygonKey(inner), slices]);
}

export function groupFrameModels(parts) {
    const groups = new Map();
    for (const { frame, part } of parts) {
        if (!frame || frame.error) continue;
        const key = frameKey(frame);
        if (!groups.has(key)) groups.set(key, { number: groups.size + 1, frame, parts: [] });
        groups.get(key).parts.push(part);
    }
    return [...groups.values()];
}

export const frameGroupId = group => `Frame_${String(group.number).padStart(2, '0')}`;
export const frameGroupFilename = group => `${frameGroupId(group)}_x${group.parts.length}.stl`;
export const frameGroupColor = number => `hsl(${(number * 137.508) % 360} 56% 48%)`;

const framePlans = new WeakMap();
export function framePlan(grid, options) {
    const cached = framePlans.get(grid);
    if (!options && cached?.config === grid.config && cached.polygons === grid.polygons) return cached.value;
    const parts = wallParts(grid);
    const settings = options ?? frameOptions(grid.config);
    for (const item of parts) {
        if (grid.config.frameEnable) item.frame = FrameGenerator.describe(item.part, grid, settings);
    }
    const value = { parts, groups: groupFrameModels(parts), ...wallDimensions(parts) };
    if (!options) framePlans.set(grid, { config: grid.config, polygons: grid.polygons, value });
    return value;
}

export function framePrintList(groups) {
    const rows = groups.map(group => [frameGroupId(group), frameGroupFilename(group), group.parts.length,
        group.parts.map(part => part.label).join(' ')].join(','));
    return ['model,file,quantity,tile_codes', ...rows, ''].join('\r\n');
}
