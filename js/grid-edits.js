import { cellKey, canStoreCoordinate, getGridExtent, isGridExtentValid, MAX_GRID_CELLS } from './grid-topology.js';
import { clearCornerSeamCuts, canonicalizeSeam } from './corner-seams.js';
import { reconcilePanelGroups, upsertPanelGroup } from './panel-groups.js';

export function readingOrder(cells) {
    return [...cells].sort((a, b) => a.row - b.row || a.col - b.col);
}

function crossesSelection(members, keys) {
    return members.some(cell => keys.has(cellKey(cell.q, cell.r))) &&
        members.some(cell => !keys.has(cellKey(cell.q, cell.r)));
}

function linearCoordinate({ q, r }, { stagger, orientation }) {
    if (stagger !== 'right') return { q, r };
    return orientation === 'flat-top' ? { q, r: r - (q & 1) } : { q: q - (r & 1), r };
}

function displayCoordinate({ q, r }, { stagger, orientation }) {
    if (stagger !== 'right') return { q, r };
    return orientation === 'flat-top' ? { q, r: r + (q & 1) } : { q: q + (r & 1), r };
}

export function copyTiles(grid, cells, mode) {
    const keys = new Set(cells.map(cell => cellKey(cell.q, cell.r)));
    const seams = grid.cornerSeams.filter(seam => [seam.a, seam.b].some(cell => keys.has(cellKey(cell.q, cell.r))));
    const groups = grid.panelExport.groups.filter(group => group.cells.some(cell => keys.has(cellKey(cell.q, cell.r))));
    const spans = new Map();
    for (const cell of grid.getActiveCells()) {
        if (!cell.groupId) continue;
        if (!spans.has(cell.groupId)) spans.set(cell.groupId, []);
        spans.get(cell.groupId).push(cell);
    }
    return {
        mode, config: structuredClone(grid.config), cells: structuredClone(readingOrder(cells)),
        seams: structuredClone(seams), groups: structuredClone(groups),
        partialSpans: new Set([...spans].filter(([, members]) => crossesSelection(members, keys)).map(([id]) => id)),
        warnings: [
            ...(seams.some(seam => crossesSelection([seam.a, seam.b], keys)) ? ['edit_partial_seam'] : []),
            ...(groups.some(group => crossesSelection(group.cells, keys)) ? ['edit_partial_panel'] : []),
            ...([...spans.values()].some(members => crossesSelection(members, keys)) ? ['edit_partial_span'] : [])
        ]
    };
}

export function pasteTiles(grid, clipboard, destination, processor, mode) {
    const { config } = grid;
    if (clipboard.mode !== mode || ['orientation', 'stagger', 'hexSize', 'gap'].some(field => config[field] !== clipboard.config[field])) {
        return { error: 'edit_copy_geometry' };
    }
    if (clipboard.cells.some(cell => cell.shape.kind === 'legacy')) return { error: 'edit_copy_legacy' };
    const start = linearCoordinate(clipboard.cells[0], config);
    const end = linearCoordinate(destination, config);
    const move = point => {
        const { q, r } = linearCoordinate(point, config);
        return displayCoordinate({ q: q + end.q - start.q, r: r + end.r - start.r }, config);
    };
    const coordinates = clipboard.cells.map(move);
    if (coordinates.some(({ q, r }) => !canStoreCoordinate(q, r, config.orientation))) return { error: 'edit_copy_limit', coordinates };
    if (coordinates.some(({ q, r }) => grid.getCell(q, r))) return { error: 'edit_copy_collision', coordinates };
    if (coordinates.length + grid.cells.size > MAX_GRID_CELLS ||
        !isGridExtentValid(getGridExtent([...grid.cells.values(), ...coordinates], config.orientation))) {
        return { error: 'edit_copy_limit', coordinates };
    }
    const draft = grid.clone();
    const clipCells = new Map(clipboard.cells.map(cell => [cellKey(cell.q, cell.r), structuredClone(cell)]));
    const isCopied = ({ q, r }) => clipCells.has(cellKey(q, r));
    for (const seam of clipboard.seams) {
        if (![seam.a, seam.b].every(isCopied)) clearCornerSeamCuts(seam, clipCells, config);
        else draft.cornerSeams.push(canonicalizeSeam(move(seam.a), move(seam.b), seam.side, seam.depthMm, seam.baseDepths));
    }
    const newSpans = new Map();
    const copiedLocks = [];
    for (const cell of clipCells.values()) {
        const target = draft.makeCell({ ...cell, ...move(cell) });
        if (mode === 'single') {
            target.imageId = target.cropRegion = null;
            if (target.locked) {
                copiedLocks.push(target);
                delete target.locked;
            }
        }
        if (target.imageId && !processor.getImage(target.imageId)) return { error: 'export_missing_image', coordinates };
        const id = cell.groupId;
        if (id && !clipboard.partialSpans.has(id)) {
            if (!newSpans.has(id)) newSpans.set(id, `group_${crypto.randomUUID()}`);
            target.groupId = newSpans.get(id);
        } else {
            clearSpan(target);
        }
        draft.cells.set(cellKey(target.q, target.r), target);
    }
    for (const group of clipboard.groups) {
        if (group.cells.every(isCopied)) upsertPanelGroup(draft.panelExport, group.cells.map(move), draft);
    }
    if (mode === 'single') {
        processor.recalculateSingleImageMapping(draft);
        for (const cell of copiedLocks) cell.locked = true;
    }
    return { draft, coordinates, warnings: clipboard.warnings };
}

export function clearSpan(cell) {
    cell.groupId = cell.groupShiftX = cell.groupShiftY = cell.groupZoom = null;
}

export function assignTiles(grid, processor, cells, imageId, mode) {
    const image = processor.getImage(imageId);
    if (cells.some(cell => cell.locked)) return false;
    if (mode === 'span' && image) {
        const id = `group_${crypto.randomUUID()}`;
        for (const cell of cells) {
            delete cell.skipArtwork;
            cell.groupId = id;
        }
        processor.recalculateGroupImageMapping(grid, cells, imageId, image.zoom || 1);
        return true;
    }
    for (const cell of cells) {
        clearSpan(cell);
        if (image) {
            delete cell.skipArtwork;
            processor.calculateCellCoverCrop(cell, image, grid);
        } else {
            cell.imageId = cell.cropRegion = null;
            cell.skipArtwork = true;
        }
    }
    return true;
}

export function bulkEdit(grid, processor, cells, action, { shape, image, mode }) {
    if (!cells.length) return { error: 'edit_select_first' };
    const keys = new Set(cells.map(({ q, r }) => cellKey(q, r)));
    if (['remove', 'shape'].includes(action) && cells.some(cell => grid.shapeEditBlocked(cell)) ||
        !['lock', 'unlock'].includes(action) && cells.some(cell => cell.locked)) return { error: 'edit_locked' };
    const draft = grid.clone();
    const targets = cells.map(cell => draft.getCell(cell.q, cell.r));
    const warnings = [];
    if (action === 'remove' || action === 'shape') {
        const bed = draft.config.bedVerify;
        draft.config.bedVerify = false;
        for (const cell of targets) {
            const valid = action === 'remove' ? draft.removeCell(cell.q, cell.r) :
                shape && shape.kind !== 'legacy' && draft.setCellShape(cell, structuredClone(shape));
            if (!valid) return { error: 'shape_invalid' };
        }
        draft.config.bedVerify = bed;
        if (draft.cornerSeams.length < grid.cornerSeams.length) warnings.push('edit_removed_seam');
        if (reconcilePanelGroups(draft.panelExport, draft)) warnings.push('edit_removed_panel');
    } else if (action === 'lock' || action === 'unlock') {
        for (const cell of targets) {
            if (action === 'lock') cell.locked = true;
            else delete cell.locked;
        }
    } else if (action === 'restore') {
        if (mode !== 'single' || !processor.getImage(processor.activeImageId)) return { error: 'edit_use_active_photo' };
        if (!targets.some(cell => cell.skipArtwork)) return { error: 'edit_no_skipped_artwork' };
        for (const cell of targets) delete cell.skipArtwork;
        processor.recalculateSingleImageMapping(draft);
    } else {
        if (action === 'photo' && !processor.getImage(image)) return { error: 'edit_choose_photo' };
        if (action === 'photo' && mode === 'single') return { error: 'edit_use_active_photo' };
        assignTiles(draft, processor, targets, action === 'omit' ? null : image, mode);
        if (mode === 'span' && grid.getActiveCells().some(cell => cell.groupId && !keys.has(cellKey(cell.q, cell.r)) &&
            cells.some(target => target.groupId === cell.groupId))) warnings.push('edit_partial_span');
    }
    return { draft, warnings };
}

export function autoPhotoAssignments(images, cells, overwrite) {
    const available = readingOrder(cells).filter(cell => !cell.locked && (overwrite || (!cell.imageId && !cell.skipArtwork)));
    const choices = images.slice(0, available.length).map((image, index) => ({ cell: available[index], image }));
    return { choices, extra: images.length - choices.length, unfilled: available.length - choices.length };
}
