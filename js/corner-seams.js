import HexMath from './hex-math.js';
import { MAX_GRID_CELLS, cellKey, starterCoordinates } from './grid-topology.js';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    throw error;
}

export function oppositeSide(side) {
    return (side + 3) % 6;
}

export function seamKey(a, b) {
    const firstBeforeSecond = a.q < b.q || (a.q === b.q && a.r <= b.r);
    const first = firstBeforeSecond ? a : b;
    const second = firstBeforeSecond ? b : a;
    return `${first.q},${first.r}|${second.q},${second.r}`;
}

export function canonicalizeSeam(a, b, side, depthMm, baseDepths) {
    const firstBeforeSecond = a.q < b.q || (a.q === b.q && a.r <= b.r);
    const [first, second] = firstBeforeSecond ? [a, b] : [b, a];
    const seam = {
        a: { q: first.q, r: first.r },
        b: { q: second.q, r: second.r },
        side: firstBeforeSecond ? side : oppositeSide(side),
        depthMm
    };
    if (baseDepths?.some(Boolean)) seam.baseDepths = firstBeforeSecond ? [...baseDepths] : [...baseDepths].reverse();
    return seam;
}

export function getCellSideCutDepth(cell, side, hexSize) {
    const shape = cell?.shape;
    if (!shape) return 0;
    if (shape.kind === 'half') {
        return shape.side === side ? Math.sqrt(3) * hexSize / 2 : 0;
    }
    if (shape.kind === 'cuts' && Array.isArray(shape.depths)) {
        return Number(shape.depths[side]) || 0;
    }
    return 0;
}

export function withSideCutDepth(shape, side, depthMm, hexSize) {
    const depths = Array(6).fill(0);
    if (shape?.kind === 'half' && Number.isInteger(shape.side) && shape.side >= 0 && shape.side <= 5) {
        depths[shape.side] = Math.sqrt(3) * hexSize / 2;
    } else if (shape?.kind === 'cuts' && Array.isArray(shape.depths)) {
        for (let i = 0; i < 6; i++) {
            depths[i] = Number(shape.depths[i]) || 0;
        }
    }
    depths[side] = depthMm;
    return depths.some(Boolean) ? { kind: 'cuts', depths } : { kind: 'full' };
}

export function getCornerSeamSide(seam, cell) {
    if (seam.a.q === cell.q && seam.a.r === cell.r) return seam.side;
    if (seam.b.q === cell.q && seam.b.r === cell.r) return oppositeSide(seam.side);
    return null;
}

function getSeamEdges(seam, cells) {
    return [seam.a, seam.b].map(({ q, r }, index) => ({
        cell: cells.get(cellKey(q, r)),
        side: index === 0 ? seam.side : oppositeSide(seam.side),
        baseDepth: seam.baseDepths?.[index] ?? 0
    }));
}

export function applyCornerSeamCuts(seam, cells, hexSize) {
    const baseDepths = getSeamEdges(seam, cells).map(({ cell, side }) => {
        const depth = getCellSideCutDepth(cell, side, hexSize);
        cell.shape = withSideCutDepth(cell.shape, side, seam.depthMm, hexSize);
        return depth;
    });
    return baseDepths.some(Boolean) ? { ...seam, baseDepths } : seam;
}

export function clearCornerSeamCuts(seam, cells, config, editedCell = null) {
    const { hexSize } = config;
    for (const { cell, side, baseDepth } of getSeamEdges(seam, cells)) {
        if (cell?.shape?.kind !== 'cuts' || cell === editedCell) continue;
        if (getCellSideCutDepth(cell, side, hexSize) !== seam.depthMm) continue;
        const restored = withSideCutDepth(cell.shape, side, baseDepth, hexSize);
        // A subsequent cut can make the original depth incompatible with the remaining tile.
        cell.shape = HexMath.getCellVertices({ ...cell, shape: restored }, config).length >= 3
            ? restored
            : withSideCutDepth(cell.shape, side, 0, hexSize);
    }
}

export function getSideOutwardNormal(side, orientation = 'flat-top') {
    const verts = HexMath.getHexVertices(0, 0, 1, orientation);
    const a = verts[side];
    const b = verts[(side + 1) % 6];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    return {
        x: (b.y - a.y) / length,
        y: -(b.x - a.x) / length
    };
}

export function getSplitCellParts(cell, config) {
    const shape = cell?.shape;
    if (!shape || shape.kind !== 'split' || !config) return [];
    const { axis, positionMm, trimMm = 0 } = shape;
    if (!Number.isInteger(axis) || axis < 0 || axis > 2 ||
        !Number.isFinite(positionMm) || positionMm <= 0 ||
        !Number.isFinite(trimMm) || trimMm < 0 ||
        !Number.isFinite(config.hexSize) || config.hexSize <= 0) {
        return [];
    }

    const flatWidth = Math.sqrt(3) * config.hexSize;
    const sideA = axis;
    const sideB = axis + 3;
    const depths1 = Array(6).fill(0);
    depths1[sideB] = (flatWidth - positionMm) + trimMm;
    const depths2 = Array(6).fill(0);
    depths2[sideA] = positionMm + trimMm;
    if (depths1[sideB] < 0 || depths2[sideA] < 0) return [];

    const shape1 = depths1.some(Boolean) ? { kind: 'cuts', depths: depths1 } : { kind: 'full' };
    const shape2 = depths2.some(Boolean) ? { kind: 'cuts', depths: depths2 } : { kind: 'full' };
    const vertices1 = HexMath.getCellVertices({ ...cell, shape: shape1 }, config);
    const vertices2 = HexMath.getCellVertices({ ...cell, shape: shape2 }, config);
    if (vertices1.length < 3 || vertices2.length < 3) return [];

    const u = getSideOutwardNormal(sideB, config.orientation);
    return [
        {
            partIndex: 0,
            suffix: '_1',
            label: `${cell.label}_1`,
            shape: shape1,
            vertices: vertices1,
            imageOffsetMm: { x: 0, y: 0 }
        },
        {
            partIndex: 1,
            suffix: '_2',
            label: `${cell.label}_2`,
            shape: shape2,
            vertices: vertices2,
            imageOffsetMm: { x: -2 * trimMm * u.x, y: -2 * trimMm * u.y }
        }
    ];
}

export function expandCellParts(cell, config) {
    if (!cell || cell.shape?.kind !== 'split') return [cell];
    const parts = getSplitCellParts(cell, config);
    if (!parts.length) return [];
    const nominal = HexMath.getHexDimensions(config.hexSize, config.orientation);
    return parts.map(part => {
        let cropRegion = cell.cropRegion ?? null;
        if (cropRegion && (part.imageOffsetMm.x !== 0 || part.imageOffsetMm.y !== 0)) {
            const scaleX = cropRegion.w / nominal.width;
            const scaleY = cropRegion.h / nominal.height;
            cropRegion = {
                ...cropRegion,
                x: cropRegion.x + part.imageOffsetMm.x * scaleX,
                y: cropRegion.y + part.imageOffsetMm.y * scaleY
            };
        }
        return {
            ...cell,
            label: part.label,
            shape: part.shape,
            cropRegion,
            imageOffsetMm: part.imageOffsetMm,
            splitPartIndex: part.partIndex,
            sourceShape: cell.shape
        };
    });
}

function layoutCellMap(config, savedCells) {
    if (config.topology === 'explicit') {
        return new Map((savedCells || []).map(cell => [cellKey(cell.q, cell.r), { ...cell, enabled: cell.enabled !== false }]));
    }
    const columns = config.columns ?? 4;
    const rows = config.rows ?? 3;
    const orientation = config.orientation ?? 'flat-top';
    const saved = new Map((savedCells || []).map(cell => [cellKey(cell.q, cell.r), cell]));
    const result = new Map();
    if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 1 || rows < 1 ||
        columns > 25 || rows > 25 || !['flat-top', 'pointy-top'].includes(orientation)) {
        fail('SEAM_INVALID_STATE', 'Invalid grid for corner seams.');
    }
    for (const { q, r } of starterCoordinates(columns, rows, orientation)) {
        const key = cellKey(q, r);
        result.set(key, { q, r, enabled: saved.get(key)?.enabled ?? true });
    }
    return result;
}

export function validateCornerSeams(seams, config = {}, savedCells = []) {
    if (seams === undefined) return [];
    if (!Array.isArray(seams) || seams.length > MAX_GRID_CELLS * 3) {
        fail('SEAM_INVALID_STATE', 'Invalid corner seams list.');
    }
    const available = layoutCellMap(config, savedCells);
    const orientation = config.orientation ?? 'flat-top';
    const stagger = config.stagger ?? 'left';
    const seen = new Set();
    const normalized = [];

    for (const seam of seams) {
        if (!isRecord(seam) || !isRecord(seam.a) || !isRecord(seam.b)) {
            fail('SEAM_INVALID_ENTRY', 'Invalid corner seam entry.');
        }
        if (!Number.isInteger(seam.a.q) || !Number.isInteger(seam.a.r) ||
            !Number.isInteger(seam.b.q) || !Number.isInteger(seam.b.r)) {
            fail('SEAM_INVALID_COORDS', 'Invalid corner seam hex coordinates.');
        }
        if (!Number.isInteger(seam.side) || seam.side < 0 || seam.side > 5) {
            fail('SEAM_INVALID_SIDE', 'Invalid corner seam side.');
        }
        if (typeof seam.depthMm !== 'number' || !Number.isFinite(seam.depthMm) || seam.depthMm <= 0 || seam.depthMm >= 1000) {
            fail('SEAM_INVALID_DEPTH', 'Corner seam cut depth must be positive and less than 1000 mm.');
        }
        if (seam.baseDepths !== undefined && (!Array.isArray(seam.baseDepths) || seam.baseDepths.length !== 2 ||
            [...seam.baseDepths].some(depth => !Number.isFinite(depth) || depth < 0 || depth >= 1000))) {
            fail('SEAM_INVALID_DEPTH', 'Invalid depths for the original cuts under the corner seam.');
        }
        const cellA = available.get(cellKey(seam.a.q, seam.a.r));
        const cellB = available.get(cellKey(seam.b.q, seam.b.r));
        if (!cellA?.enabled || !cellB?.enabled) {
            fail('SEAM_CELL_UNAVAILABLE', 'Corner seam references a missing or inactive hex.');
        }
        const offset = HexMath.getNeighborOffset(seam.side, orientation, stagger, seam.a.q, seam.a.r);
        if (!offset || seam.a.q + offset.q !== seam.b.q || seam.a.r + offset.r !== seam.b.r) {
            fail('SEAM_NOT_ADJACENT', 'Corner seam hexes must share the specified edge.');
        }
        const canonical = canonicalizeSeam(seam.a, seam.b, seam.side, seam.depthMm, seam.baseDepths);
        const key = seamKey(canonical.a, canonical.b);
        if (seen.has(key)) {
            fail('SEAM_DUPLICATE', 'Duplicate corner seam between the same pair of hexes.');
        }
        seen.add(key);
        normalized.push(canonical);
    }

    return normalized;
}

export function reconcileCornerSeams(seams, grid) {
    if (!Array.isArray(seams) || !grid) return [];
    const orientation = grid.config?.orientation ?? 'flat-top';
    const stagger = grid.config?.stagger ?? 'left';
    const seen = new Set();
    const result = [];

    for (const seam of seams) {
        const cellA = grid.getCell(seam.a.q, seam.a.r);
        const cellB = grid.getCell(seam.b.q, seam.b.r);
        if (!cellA?.enabled || !cellB?.enabled) continue;

        let matchedSide = -1;
        for (let side = 0; side < 6; side++) {
            const offset = HexMath.getNeighborOffset(side, orientation, stagger, cellA.q, cellA.r);
            if (offset && cellA.q + offset.q === cellB.q && cellA.r + offset.r === cellB.r) {
                matchedSide = side;
                break;
            }
        }
        if (matchedSide === -1) continue;

        const canonical = canonicalizeSeam(cellA, cellB, matchedSide, seam.depthMm);
        const key = seamKey(canonical.a, canonical.b);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(canonical);
    }

    return result;
}

export function computeImageOffsets(cells, cornerSeams, config) {
    const offsets = new Map();
    const cellList = Array.from(cells || []);
    for (const cell of cellList) {
        offsets.set(cellKey(cell.q, cell.r), { x: 0, y: 0 });
    }
    if (!cellList.length || !Array.isArray(cornerSeams) || !cornerSeams.length) {
        return offsets;
    }

    const cellMap = new Map(cellList.map(cell => [cellKey(cell.q, cell.r), cell]));
    const { hexSize, orientation = 'flat-top', stagger = 'left', gap = 0 } = config || {};

    const activeSeams = [];
    const seamKeys = new Set();
    for (const seam of cornerSeams) {
        const cellA = cellMap.get(cellKey(seam.a.q, seam.a.r));
        const cellB = cellMap.get(cellKey(seam.b.q, seam.b.r));
        if (!cellA || !cellB) continue;
        const dA = getCellSideCutDepth(cellA, seam.side, hexSize);
        const dB = getCellSideCutDepth(cellB, oppositeSide(seam.side), hexSize);
        if (dA + dB <= 0) continue;
        const key = seamKey(cellA, cellB);
        if (seamKeys.has(key)) continue;
        seamKeys.add(key);
        activeSeams.push({ seam, cellA, cellB, dA, dB });
    }
    if (!activeSeams.length) {
        return offsets;
    }

    const componentOf = new Map();
    const components = [];
    for (const startCell of cellList) {
        const startKey = cellKey(startCell.q, startCell.r);
        if (componentOf.has(startKey)) continue;
        const compId = components.length;
        const compCells = [startCell];
        componentOf.set(startKey, compId);
        for (let i = 0; i < compCells.length; i++) {
            const current = compCells[i];
            for (let side = 0; side < 6; side++) {
                const delta = HexMath.getNeighborOffset(side, orientation, stagger, current.q, current.r);
                if (!delta) continue;
                const nKey = cellKey(current.q + delta.q, current.r + delta.r);
                const neighbor = cellMap.get(nKey);
                if (!neighbor || componentOf.has(nKey)) continue;
                if (seamKeys.has(seamKey(current, neighbor))) continue;
                componentOf.set(nKey, compId);
                compCells.push(neighbor);
            }
        }
        components.push(compCells);
    }

    const positions = new Map(cellList.map(({ q, r }) => [
        cellKey(q, r), HexMath.axialToPixel(q, r, hexSize, orientation, gap, stagger)
    ]));
    const positionOrder = [...positions.keys()].sort((a, b) => {
        const first = positions.get(a);
        const second = positions.get(b);
        return Math.abs(first.x - second.x) > 1e-9 ? first.x - second.x : first.y - second.y;
    });

    const compAdj = Array.from({ length: components.length }, () => []);
    const planes = [];
    for (const entry of activeSeams) {
        const { seam, cellA, cellB, dA, dB } = entry;
        const u = getSideOutwardNormal(seam.side, orientation);
        const shift = dA + dB;
        const deltaAB = { x: -shift * u.x, y: -shift * u.y };
        const compA = componentOf.get(cellKey(cellA.q, cellA.r));
        const compB = componentOf.get(cellKey(cellB.q, cellB.r));
        if (compA !== compB) {
            compAdj[compA].push({ to: compB, dx: deltaAB.x, dy: deltaAB.y });
            compAdj[compB].push({ to: compA, dx: -deltaAB.x, dy: -deltaAB.y });
        } else {
            const posA = positions.get(cellKey(cellA.q, cellA.r));
            const posB = positions.get(cellKey(cellB.q, cellB.r));
            const midX = (posA.x + posB.x) / 2;
            const midY = (posA.y + posB.y) / 2;
            const axis = seam.side % 3;
            const normal = getSideOutwardNormal(axis, orientation);
            const distance = midX * normal.x + midY * normal.y;
            let plane = planes.find(plane => plane.compId === compA && plane.axis === axis &&
                Math.abs(plane.distance - distance) <= 1e-6);
            if (!plane) {
                plane = { compId: compA, axis, distance, normal, direction: u, seams: [] };
                planes.push(plane);
            }
            const along = -midX * normal.y + midY * normal.x;
            plane.seams.push({ along, shift });
        }
    }

    const compOffsets = Array.from({ length: components.length }, () => ({ x: 0, y: 0 }));
    const visitedComp = new Set();
    for (const key of positionOrder) {
        const root = componentOf.get(key);
        if (visitedComp.has(root)) continue;
        const queue = [root];
        visitedComp.add(root);
        for (let i = 0; i < queue.length; i++) {
            const comp = queue[i];
            const base = compOffsets[comp];
            for (const edge of compAdj[comp]) {
                if (visitedComp.has(edge.to)) continue;
                visitedComp.add(edge.to);
                compOffsets[edge.to] = { x: base.x + edge.dx, y: base.y + edge.dy };
                queue.push(edge.to);
            }
        }
    }

    for (const cell of cellList) {
        const key = cellKey(cell.q, cell.r);
        const base = compOffsets[componentOf.get(key)];
        offsets.set(key, { x: base.x, y: base.y });
    }

    // A continuous fold may cross several edges. Apply its shift once, using
    // the nearest cut along the fold when neighboring depths differ.
    for (const { compId, distance, normal, direction, seams } of planes) {
        const sign = normal.x * direction.x + normal.y * direction.y;
        for (const cell of components[compId]) {
            const key = cellKey(cell.q, cell.r);
            const { x, y } = positions.get(key);
            if ((x * normal.x + y * normal.y - distance) * sign <= 1e-6) continue;
            const along = -x * normal.y + y * normal.x;
            const nearest = seams.reduce((best, seam) =>
                Math.abs(seam.along - along) < Math.abs(best.along - along) ? seam : best);
            const current = offsets.get(key);
            current.x -= nearest.shift * direction.x;
            current.y -= nearest.shift * direction.y;
        }
    }

    return offsets;
}
