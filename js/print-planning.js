import GridManager from './grid-manager.js';
import HexMath from './hex-math.js';
import FrameGenerator, { frameOptions } from './frame-generator.js';
import { bedRotation, wallDimensions, wallParts } from './print-geometry.js';
import { expandCellParts } from './corner-seams.js';
import { cellKey, starterCoordinates } from './grid-topology.js';
import { arePanelCellsConnected, validatePanelExport } from './panel-groups.js';
import { getPanelGeometry, getPanelRaster, panelPolygons, panelRasterAtScale, panelTileScale } from './panel-export.js';

const keyOf = ({ q, r }) => cellKey(q, r);
const EMPTY_MARGIN = 1e-6;

export function fitWall(grid, { width, height, margin, gap, bedMargin = 0, syncWidth = false }) {
    const availableX = width - 2 * margin, availableY = height - 2 * margin;
    if (!(availableX > 0 && availableY > 0)) return { error: 'fit_wall_margin' };
    if (!grid.cells.size) return { error: 'fit_wall_empty' };
    if (grid.hasLockedCells()) return { error: 'edit_geometry_locked' };
    const draft = grid.clone();
    const frame = frameOptions(grid.config);
    if (syncWidth) frame.width = Math.max(1, gap);
    const enabled = grid.config.frameEnable;
    const bed = grid.config.bedVerify;
    const options = { ...draft.config, gap };
    // Work in the same 0.1 mm increments as the size input. Increasing S
    // restores over-cut shapes or clearance, but eventually exceeds the envelope.
    let low = 100, high = 5000;
    let result = null;
    while (low <= high) {
        const tick = Math.floor((low + high) / 2);
        const hexSize = tick / 10;
        draft.config = { ...options, hexSize };
        draft.invalidateGeometry();
        const parts = wallParts(draft);
        let valid = parts.length === draft.cells.size + draft.getActiveCells().filter(cell => cell.shape?.kind === 'split').length;
        let tooBig = false;
        for (const item of parts) {
            if (item.polygon.length < 3) valid = false;
            if (enabled) {
                item.frame = FrameGenerator.describe(item.part, draft, frame);
                if (item.frame.error) valid = false;
            }
            if (bed && item.polygon.length > 2) {
                const { bedX, bedY } = options;
                const fits = bounds => bedRotation(bounds, bedX, bedY, bedMargin) !== null;
                if (!fits(HexMath.getPolygonBounds(item.polygon)) || (item.frame?.bounds.width && !fits(item.frame.bounds))) tooBig = true;
            }
        }
        if (bed && draft.panelExport.groups.some(group => {
            const cells = group.cells.map(({ q, r }) => draft.getCell(q, r));
            const bounds = panelBoundsForCells(draft, cells);
            // A cut or split may erase the panel at this size. Increasing S
            // can restore it, so an empty polygon cannot set the upper bound.
            return bounds.width > 0 && bounds.height > 0 &&
                bedRotation(bounds, options.bedX, options.bedY, bedMargin) === null;
        })) tooBig = true;
        const { wall } = wallDimensions(parts);
        if (tooBig || wall.width > availableX + EMPTY_MARGIN || wall.height > availableY + EMPTY_MARGIN) {
            high = tick - 1;
        } else {
            if (valid) result = {
                hexSize, gap, columns: options.columns, rows: options.rows, orientation: options.orientation,
                wall, remainingX: (width - wall.width) / 2, remainingY: (height - wall.height) / 2
            };
            low = tick + 1;
        }
    }
    return result ?? { error: 'fit_wall_impossible' };
}

export function starterCandidates(targetCount, width, height) {
    const aspect = width / height;
    const candidates = [];
    for (const orientation of ['flat-top', 'pointy-top']) {
        const ranked = [];
        for (let rows = 1; rows <= 25; rows++) {
            for (let columns = 1; columns <= 25; columns++) {
                const countError = Math.abs(columns * rows - targetCount) / targetCount;
                if (countError > (targetCount < 5 ? 0.5 : 0.33)) continue;
                const w = orientation === 'flat-top' ? 1.5 * (columns - 1) + 2 : (columns + (rows > 1 ? 0.5 : 0)) * Math.sqrt(3);
                const h = orientation === 'pointy-top' ? 1.5 * (rows - 1) + 2 : (rows + (columns > 1 ? 0.5 : 0)) * Math.sqrt(3);
                const rangeError = Math.abs(Math.log((w / h) / aspect));
                ranked.push({ rows, columns, orientation, score: rangeError + countError });
            }
        }
        candidates.push(...ranked.sort((a, b) => a.score - b.score).slice(0, 4));
    }
    return candidates.sort((a, b) => a.score - b.score);
}

export function fitStarter(grid, candidate, inputs) {
    const draft = new GridManager();
    draft.config = { ...grid.config, ...candidate, topology: 'explicit' };
    for (const point of starterCoordinates(candidate.columns, candidate.rows, candidate.orientation)) {
        draft.cells.set(keyOf(point), draft.makeCell({ ...point, shape: { kind: 'full' } }));
    }
    return fitWall(draft, inputs);
}

function union(a, b) {
    const minX = Math.min(a.minX, b.minX), minY = Math.min(a.minY, b.minY);
    const maxX = Math.max(a.maxX, b.maxX), maxY = Math.max(a.maxY, b.maxY);
    return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function panelBoundsForCells(grid, cells, gap = grid.panelExport.gapMm) {
    const vertices = cells.flatMap(cell => panelPolygons(cell, grid.config, gap).flatMap(part => part.vertices));
    return HexMath.getPolygonBounds(vertices);
}

export function describeProposedGroup(grid, cells, margin) {
    if (cells.some(cell => cell.skipArtwork)) return { error: 'auto_panel_omitted' };
    if (cells.length < 2 || !arePanelCellsConnected(cells, grid.config)) return { error: 'panel_error_disconnected' };
    const bounds = panelBoundsForCells(grid, cells);
    const rotation = bedRotation(bounds, grid.config.bedX, grid.config.bedY, margin);
    if (rotation === null) return { error: 'print_bed_exceeded' };
    if (!panelRasterAtScale(bounds, Math.max(...cells.map(cell => panelTileScale(cell, grid.config))))) {
        return { error: 'export_too_large' };
    }
    return { cells, bounds, rotation };
}

export function proposePanels(grid, cells, { margin = 0, replace = false } = {}) {
    const { bedX, bedY } = grid.config;
    const eligible = new Set(cells.map(keyOf));
    const kept = grid.panelExport.groups.filter(group => !replace || group.cells.some(cell => !eligible.has(keyOf(cell))));
    const reserved = new Set(kept.flatMap(group => group.cells.map(keyOf)));
    const available = cells.filter(cell => !reserved.has(keyOf(cell)));
    const omitted = available.filter(cell => cell.skipArtwork);
    const candidates = available.filter(cell => !cell.skipArtwork);
    const panelFit = new Map(candidates.map(cell => [keyOf(cell), panelBoundsForCells(grid, [cell])]));
    const rotationFor = bounds => bedRotation(bounds, bedX, bedY, margin);
    const tooBig = [];
    const printCounts = new Map();
    const nodes = new Map();
    for (const cell of candidates) {
        const key = keyOf(cell);
        const singleParts = expandCellParts(cell, grid.config).map(part => HexMath.getPolygonBounds(HexMath.getCellVertices(part, grid.config)));
        const scale = panelTileScale(cell, grid.config);
        if (!singleParts.length || singleParts.some(bounds => rotationFor(bounds) === null)) tooBig.push(cell);
        else if (rotationFor(panelFit.get(key)) !== null && panelRasterAtScale(panelFit.get(key), scale)) {
            printCounts.set(key, singleParts.length);
            nodes.set(key, { cell, key, bounds: panelFit.get(key), scale, neighbors: [] });
        }
    }
    for (const node of nodes.values()) {
        node.neighbors = grid.getActiveNeighbors(node.cell).map(({ cell }) => keyOf(cell)).filter(key => nodes.has(key));
    }
    const rowFirst = (a, b) => a.cell.row - b.cell.row || a.cell.col - b.cell.col;
    const colFirst = (a, b) => a.cell.col - b.cell.col || a.cell.row - b.cell.row;
    const edgeFirst = (a, b) => a.neighbors.length - b.neighbors.length || rowFirst(a, b);
    const variants = [rowFirst, colFirst, edgeFirst].map(order => {
        const ordered = [...nodes.values()].sort(order);
        const unplaced = new Set(nodes.keys());
        const groups = [];
        for (const node of ordered) {
            if (!unplaced.delete(node.key)) continue;
            const members = [node.cell];
            let bounds = node.bounds;
            let scale = node.scale;
            const frontier = new Set(node.neighbors.filter(key => unplaced.has(key)));
            while (frontier.size) {
                let best;
                let nextBounds;
                for (const key of frontier) {
                    if (!unplaced.has(key)) { frontier.delete(key); continue; }
                    const candidate = nodes.get(key);
                    const envelope = union(bounds, candidate.bounds);
                    if (rotationFor(envelope) === null || !panelRasterAtScale(envelope, Math.max(scale, candidate.scale))) {
                        frontier.delete(key);
                        continue;
                    }
                    if (!best || compactness(candidate, envelope, best, nextBounds, order) < 0) {
                        best = candidate;
                        nextBounds = envelope;
                    }
                }
                if (!best) break;
                bounds = nextBounds;
                scale = Math.max(scale, best.scale);
                members.push(best.cell);
                frontier.delete(best.key);
                unplaced.delete(best.key);
                for (const key of best.neighbors) if (unplaced.has(key)) frontier.add(key);
            }
            if (members.length > 1) groups.push({ cells: members, bounds, rotation: rotationFor(bounds) });
        }
        const grouped = groups.reduce((sum, group) => sum + group.cells.reduce((parts, cell) => parts + printCounts.get(keyOf(cell)), 0), 0);
        const score = groups.length + [...printCounts.values()].reduce((sum, count) => sum + count, 0) - grouped;
        return { groups, score };
    });
    const { groups } = variants.sort((a, b) => a.score - b.score || a.groups.length - b.groups.length)[0];
    return { margin, kept, candidates, groups, tooBig, reserved, omitted };
}

function compactness(candidate, envelope, best, bestEnvelope, order) {
    return envelope.width * envelope.height - bestEnvelope.width * bestEnvelope.height || order(candidate, best);
}

export function panelProposalState(grid, proposal) {
    const ids = new Set(grid.panelExport.groups.map(group => group.id));
    let counter = 0;
    const nextId = () => {
        let id;
        do { id = `auto_${++counter}`; } while (ids.has(id));
        return id;
    };
    const state = validatePanelExport({
        gapMm: grid.panelExport.gapMm,
        groups: [...proposal.kept, ...proposal.groups.map(group => ({
            id: nextId(), cells: group.cells.map(({ q, r }) => ({ q, r }))
        }))]
    }, grid.config, grid.getAllCells());
    for (const group of state.groups.slice(proposal.kept.length)) {
        const geometry = getPanelGeometry(group, grid);
        if (geometry.members.some(cell => cell.skipArtwork)) throw new RangeError('Panel contains omitted artwork.');
        if (bedRotation(geometry.bbox, grid.config.bedX, grid.config.bedY, proposal.margin) === null) {
            throw new RangeError('Panel exceeds the print bed.');
        }
        getPanelRaster(geometry, grid);
    }
    return state;
}
