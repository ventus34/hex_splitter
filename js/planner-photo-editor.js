import HexMath from './hex-math.js';
import { cellKey } from './grid-topology.js';
import { i18n } from './i18n.js';
import { snapAxis } from './image-snap.js';

const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const ZOOM_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];
const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5M20 3.5v5h-5" stroke="#0d0e11" stroke-width="3.6"/>' +
    '<path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5M20 3.5v5h-5" stroke="#ffffff" stroke-width="1.8"/></svg>'
)}") 12 12, grab`;

function rotatedBounds(width, height, angleDeg) {
    const normalized = ((angleDeg % 360) + 360) % 360;
    if (normalized === 0) return { width, height };
    const rad = (normalized * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    return {
        width: Math.round(width * cos + height * sin),
        height: Math.round(width * sin + height * cos)
    };
}

export default class PlannerPhotoEditor {
    constructor({ planner, library, canEdit, onChange }) {
        Object.assign(this, { planner, library, canEdit, onChange });
        this.grid = planner.gridManager;
        this.processor = planner.imageProcessor;
        this.tools = document.getElementById('planner-photo-tools');
        this.moveButton = document.getElementById('planner-photo-move');
        this.message = document.getElementById('planner-photo-message');
        this.inputs = {
            rotation: document.getElementById('planner-photo-rotation'),
            zoom: document.getElementById('planner-photo-zoom')
        };
        this.steppers = this.tools.querySelectorAll('[data-photo-step]');
        this.hoveredHandle = null;

        for (const [field, input] of Object.entries(this.inputs)) {
            input.addEventListener('focus', () => { this.fieldSelection = this.selection; });
            input.addEventListener('change', () => {
                if (this.fieldSelection === this.selection) this.change(field, input.valueAsNumber);
            });
            input.addEventListener('keydown', event => {
                if (event.key === 'Enter') input.blur();
            });
        }
        for (const button of this.steppers) {
            button.addEventListener('click', () => {
                const target = this.target();
                if (!target) return;
                const { photoField, photoStep } = button.dataset;
                this.change(photoField, this.value(photoField, target) + Number(photoStep));
            });
        }
        document.getElementById('planner-photo-close').addEventListener('click', () => this.close(true));
        this.moveButton.addEventListener('pointerdown', event => this.beginDrag(event));
        this.moveButton.addEventListener('pointermove', event => this.moveDrag(event));
        this.moveButton.addEventListener('keydown', event => this.moveWithKeys(event));
        this.tools.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                this.close(true);
            }
        });

        window.addEventListener('pointerup', event => this.endDrag(event));
        window.addEventListener('pointercancel', event => this.endDrag(event, true));
        window.addEventListener('blur', () => this.cancelDrag());
        window.addEventListener('keydown', event => {
            if (event.key === 'Escape' && this.drag) {
                event.preventDefault();
                this.cancelDrag();
            }
        });
        for (const element of [planner.canvas, this.moveButton]) {
            element.addEventListener('lostpointercapture', event => this.endDrag(event, true));
        }
    }

    target() {
        if (!this.selection || !this.canEdit() || this.planner.interactionMode === 'groups') return null;
        const { key, imageId } = this.selection;
        if (key !== this.planner.selectedCellKey) return null;
        const cell = this.grid.cells.get(key);
        const image = this.processor.getImage(imageId);
        if (!image || !cell?.enabled || cell.imageId !== imageId) return null;
        const mode = this.library.mode;
        const groupId = mode === 'span' ? cell.groupId : null;
        const single = mode === 'single' && imageId === this.processor.activeImageId;
        return { key, cell, image, groupId, mode: single ? 'single' : groupId ? 'span' : 'multi' };
    }

    select(cell) {
        this.cancelDrag();
        this.error = false;
        this.hoveredHandle = null;
        this.selection = cell?.imageId ? { key: cellKey(cell.q, cell.r), imageId: cell.imageId } : null;
        if (!this.selection) this.tools.hidden = true;
        this.planner.scheduleRender();
    }

    close(focusCanvas = false) {
        if (!this.selection) return false;
        this.select(null);
        if (focusCanvas) this.planner.canvas.focus({ preventScroll: true });
        return true;
    }

    finishInput() {
        const active = document.activeElement;
        if (Object.values(this.inputs).includes(active)) active.blur();
    }

    value(field, { cell, image, mode }) {
        if (field === 'rotation') return Math.round(image.rotation ?? 0);
        const zoom = mode === 'span' ? cell.groupZoom ?? image.zoom : image.zoom;
        return Math.round((zoom ?? 1) * 100);
    }

    async change(field, value) {
        const target = this.target();
        if (!target || this.drag || this.pending || this.grid.hasLockedCells(target.image.id)) return;
        const input = this.inputs[field];
        const previous = this.value(field, target);
        const amount = Number.isFinite(value) ? Math.round(value) : previous;
        const next = field === 'rotation' ? ((amount % 360) + 360) % 360 : clamp(amount, 100, 500);
        input.value = String(next);
        if (next === previous) return;

        const selection = this.selection;
        this.pending = true;
        this.error = false;
        let saved = false;
        try {
            saved = field === 'rotation' ? await this.library.changeRotation(target.image.id, next)
                : await this.library.changeZoom(target.image.id, next / 100);
        } catch (error) {
            console.error('Photo adjustment failed:', error);
        } finally {
            this.pending = false;
        }
        if (this.selection === selection && !saved) {
            this.error = true;
            input.value = String(this.value(field, target));
        }
        this.planner.scheduleRender();
    }

    canMove(target) {
        if (target.cell.locked) return false;
        if (target.mode === 'single') return !this.grid.hasLockedCells(target.image.id);
        return !target.groupId || !this.grid.getActiveCells().some(cell => cell.groupId === target.groupId && cell.locked);
    }

    moveOrigin(target) {
        const { cell, image, mode } = target;
        if (mode === 'single') {
            return { x: this.grid.config.singleImageOffsetX ?? 0, y: this.grid.config.singleImageOffsetY ?? 0 };
        }
        if (mode === 'span') return { x: cell.groupShiftX ?? 0, y: cell.groupShiftY ?? 0 };
        if (cell.cropRegion) return { ...cell.cropRegion };
        const copy = { ...cell };
        this.processor.calculateCellCoverCrop(copy, image, this.grid);
        return copy.cropRegion;
    }

    moveCrop(grid, target, origin, { x, y, tolerance = 0 }) {
        const { key, image, mode, groupId } = target;
        const cell = grid.cells.get(key);
        if (mode === 'single') {
            const guides = this.processor.recalculateSingleImageMapping(grid, { x: origin.x + x, y: origin.y + y, tolerance });
            return guides && this.sharedGuides(guides, grid.getBoundingBoxMm());
        }
        if (mode === 'span') {
            const cells = grid.getActiveCells().filter(other => other.groupId === groupId);
            const guides = this.processor.recalculateGroupImageMapping(grid, cells, image.id,
                cell.groupZoom || 1, origin.x + x, origin.y + y, tolerance);
            return guides && this.sharedGuides(guides, grid.getBoundingBoxOfCells(cells));
        }

        const { width, height } = image.rotatedCanvas ?? image;
        const { hexSize, orientation } = grid.config;
        const nominal = HexMath.getHexDimensions(hexSize, orientation);
        const scaleX = origin.w / nominal.width;
        const scaleY = origin.h / nominal.height;
        const horizontal = snapAxis(origin.x - x * scaleX, 0, Math.max(0, width - origin.w), tolerance * scaleX);
        const vertical = snapAxis(origin.y - y * scaleY, 0, Math.max(0, height - origin.h), tolerance * scaleY);
        cell.cropRegion = { ...origin, x: horizontal.position, y: vertical.position };
        return { x: horizontal.guide, y: vertical.guide, bounds: grid.getBoundingBoxOfCells([cell]) };
    }

    sharedGuides({ x, y }, bounds) {
        // Shared crops move in wall coordinates. The guides mark the opposite edge of the source.
        return { x: x === undefined ? x : 1 - x, y: y === undefined ? y : 1 - y, bounds };
    }

    applyDraftZoom(draft, target, nextZoom) {
        const { image, mode } = target;
        if (mode === 'span') {
            this.processor.recalculateSpanImageMapping(draft, image.id, nextZoom);
            return;
        }
        const prevZoom = image.zoom;
        image.zoom = nextZoom;
        try {
            if (mode === 'single') {
                this.processor.recalculateSingleImageMapping(draft);
            } else {
                for (const draftCell of draft.getAllCells()) {
                    if (!draftCell.enabled || draftCell.locked || draftCell.imageId !== image.id) continue;
                    const originalCrop = this.grid.cells.get(cellKey(draftCell.q, draftCell.r))?.cropRegion;
                    this.processor.calculateCellCoverCrop(draftCell, image, draft, originalCrop);
                }
            }
        } finally {
            image.zoom = prevZoom;
        }
    }

    applyDraftRotation(draft, target, nextDeg, rotSize) {
        const { image, mode } = target;
        const prevRotated = image.rotatedCanvas;
        image.rotatedCanvas = nextDeg === 0 ? null : rotSize;
        try {
            if (mode === 'single') {
                this.processor.recalculateSingleImageMapping(draft);
            } else if (mode === 'span') {
                this.processor.recalculateSpanImageMapping(draft, image.id, undefined);
            } else {
                for (const draftCell of draft.getAllCells()) {
                    if (!draftCell.enabled || draftCell.locked || draftCell.imageId !== image.id) continue;
                    this.processor.calculateCellCoverCrop(draftCell, image, draft, null);
                }
            }
        } finally {
            image.rotatedCanvas = prevRotated;
        }
    }

    getHandles() {
        const target = this.target();
        if (!target || this.grid.hasLockedCells(target.image.id)) return null;
        const { hexSize, orientation } = this.grid.config;
        const nominal = HexMath.getHexDimensions(hexSize, orientation);
        const drag = this.drag;
        const cell = drag?.draft?.cells.get(target.key) ?? target.cell;
        const liveRotation = drag?.kind === 'rotate' && drag.rotation !== undefined
            ? { rotation: drag.rotation, sourceSize: drag.rotSize } : {};
        return this.getTransformBox(target, nominal, cell, liveRotation);
    }

    hitTestHandle(clientX, clientY, pointerType = 'mouse') {
        const box = this.getHandles();
        if (!box) return null;
        const rect = this.planner.canvas.getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        const isTouch = pointerType === 'touch';
        const knobRadius = isTouch ? 20 : 12;
        const cornerRadius = isTouch ? 18 : 10;

        if (Math.hypot(x - box.rotateKnob.x, y - box.rotateKnob.y) <= knobRadius) {
            return { kind: 'rotate', id: 'knob', box };
        }
        for (const corner of box.corners) {
            if (Math.hypot(x - corner.x, y - corner.y) <= cornerRadius) {
                return { kind: 'zoom', id: corner.id, corner, box };
            }
        }
        if (!isTouch) {
            for (const corner of box.corners) {
                const dx = x - corner.x;
                const dy = y - corner.y;
                const dist = Math.hypot(dx, dy);
                if (dist > cornerRadius && dist <= 24 && (dx * corner.nx + dy * corner.ny) / dist > 0.1) {
                    return { kind: 'rotate', id: `outer-${corner.id}`, corner, box };
                }
            }
        }
        return null;
    }

    getCursorAt(clientX, clientY) {
        const hit = this.hitTestHandle(clientX, clientY, 'mouse');
        const nextHovered = hit?.id ?? null;
        if (this.hoveredHandle !== nextHovered) {
            this.hoveredHandle = nextHovered;
            this.planner.scheduleRender();
        }
        if (!hit) return null;
        if (hit.kind === 'rotate') return ROTATE_CURSOR;
        const deg = ((hit.corner.angle * 180 / Math.PI) % 180 + 180) % 180;
        const sector = Math.round(deg / 45) % 4;
        return ZOOM_CURSORS[sector];
    }

    beginHandleDrag(event) {
        if (event.button !== 0 || !event.isPrimary || this.drag || this.pending) return false;
        const hit = this.hitTestHandle(event.clientX, event.clientY, event.pointerType);
        if (!hit) return false;
        const target = this.target();
        if (!target) return false;
        event.preventDefault();
        this.planner.canvas.focus({ preventScroll: true });

        const rect = this.planner.canvas.getBoundingClientRect();
        const px = event.clientX - rect.left;
        const py = event.clientY - rect.top;

        let pivot = hit.box.center;
        if (hit.kind === 'zoom' && target.mode === 'multi') {
            const { hexSize, orientation, gap, stagger } = this.grid.config;
            const centerMm = HexMath.axialToPixel(target.cell.q, target.cell.r, hexSize, orientation, gap, stagger);
            pivot = this.planner.worldToScreen(centerMm.x, centerMm.y);
        }

        const startDist = Math.max(8, Math.hypot(px - pivot.x, py - pivot.y));
        const startAngle = Math.atan2(py - pivot.y, px - pivot.x);
        this.drag = {
            kind: hit.kind,
            handleId: hit.id,
            target,
            pivot,
            startZoom: this.value('zoom', target) / 100,
            startDist,
            startRotation: this.value('rotation', target),
            startAngle,
            cells: this.grid.cells,
            config: this.grid.config,
            pointerId: event.pointerId,
            element: this.planner.canvas,
            x: event.clientX,
            y: event.clientY,
            cursor: { x: px, y: py }
        };
        this.planner.canvas.setPointerCapture?.(event.pointerId);
        this.tools.classList.add('dragging');
        this.planner.canvas.style.cursor = hit.kind === 'rotate' ? ROTATE_CURSOR : 'grabbing';
        this.planner.scheduleRender();
        return true;
    }

    beginDrag(event) {
        if (event.button !== 0 || !event.isPrimary || this.drag || this.pending) return false;
        const target = this.target();
        if (!target || !this.canMove(target)) return false;
        this.drag = {
            kind: 'move',
            target, origin: this.moveOrigin(target),
            cells: this.grid.cells, config: this.grid.config, zoom: this.planner.zoom,
            pointerId: event.pointerId, element: event.currentTarget, x: event.clientX, y: event.clientY
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        this.tools.classList.add('dragging');
        this.planner.canvas.style.cursor = 'grabbing';
        return true;
    }

    moveDrag(event) {
        const drag = this.drag;
        if (drag?.pointerId !== event.pointerId) return false;

        if (drag.kind === 'move') {
            const x = event.clientX - drag.x;
            const y = event.clientY - drag.y;
            if (!drag.draft && Math.hypot(x, y) < 4) return true;

            // Render the live crop from a draft. Autosave, exports and undo see only the completed drag.
            drag.draft ??= this.grid.clone();
            drag.delta = {
                x: x / drag.zoom, y: y / drag.zoom,
                tolerance: this.planner.selectionEditor?.snap.checked && !event.altKey ? 6 / drag.zoom : 0
            };
            drag.guides = this.moveCrop(drag.draft, drag.target, drag.origin, drag.delta);
            this.planner.scheduleRender();
            return true;
        }

        const rect = this.planner.canvas.getBoundingClientRect();
        const px = event.clientX - rect.left;
        const py = event.clientY - rect.top;
        drag.cursor = { x: px, y: py };

        if (drag.kind === 'zoom') {
            const currentDist = Math.hypot(px - drag.pivot.x, py - drag.pivot.y);
            const rawPct = drag.startZoom * 100 * (currentDist / drag.startDist);
            const snapped = event.shiftKey ? Math.round(rawPct / 10) * 10 : Math.round(rawPct);
            const nextPct = clamp(snapped, 100, 500);
            const nextZoom = nextPct / 100;
            drag.draft = this.grid.clone();
            this.applyDraftZoom(drag.draft, drag.target, nextZoom);
            drag.zoom = nextZoom;
            drag.snapped = event.shiftKey;
            drag.hudText = `${nextPct}%`;
            this.inputs.zoom.value = String(nextPct);
            this.planner.scheduleRender();
            return true;
        }

        if (drag.kind === 'rotate') {
            const currentAngle = Math.atan2(py - drag.pivot.y, px - drag.pivot.x);
            const rawDeg = drag.startRotation + (currentAngle - drag.startAngle) * 180 / Math.PI;
            let angle = rawDeg;
            let snapped = false;
            if (event.shiftKey) {
                angle = Math.round(rawDeg / 15) * 15;
                snapped = true;
            } else if (this.planner.selectionEditor?.snap.checked && !event.altKey) {
                const nearest90 = Math.round(rawDeg / 90) * 90;
                if (Math.abs(rawDeg - nearest90) <= 3) {
                    angle = nearest90;
                    snapped = true;
                }
            }
            const nextDeg = ((Math.round(angle) % 360) + 360) % 360;
            const rotSize = rotatedBounds(drag.target.image.width, drag.target.image.height, nextDeg);
            drag.draft = this.grid.clone();
            this.applyDraftRotation(drag.draft, drag.target, nextDeg, rotSize);
            drag.rotation = nextDeg;
            drag.rotSize = rotSize;
            drag.snapped = snapped;
            drag.hudText = `${nextDeg}°`;
            this.inputs.rotation.value = String(nextDeg);
            this.planner.scheduleRender();
            return true;
        }

        return false;
    }

    cancelDrag() {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        if (drag.element.hasPointerCapture?.(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
        this.tools.classList.remove('dragging');
        this.planner.canvas.style.cursor = '';
        if (drag.kind === 'zoom' || drag.kind === 'rotate') {
            const target = this.target();
            if (target) {
                this.inputs.zoom.value = String(this.value('zoom', target));
                this.inputs.rotation.value = String(this.value('rotation', target));
            }
        }
        this.planner.scheduleRender();
    }

    endDrag(event, cancelled = false) {
        const drag = this.drag;
        if (drag?.pointerId !== event.pointerId) return;
        this.cancelDrag();
        if (cancelled || drag.cells !== this.grid.cells || drag.config !== this.grid.config) return;
        const target = this.target();
        if (!target || target.cell !== drag.target.cell || target.mode !== drag.target.mode) return;

        if (drag.kind === 'move') {
            if (!drag.draft || !this.canMove(target)) return;
            this.moveCrop(this.grid, target, drag.origin, drag.delta);
            this.onChange();
        } else if (drag.kind === 'zoom') {
            if (this.grid.hasLockedCells(target.image.id) || drag.zoom === undefined) return;
            const nextPct = Math.round(drag.zoom * 100);
            if (nextPct !== Math.round(drag.startZoom * 100)) void this.change('zoom', nextPct);
        } else if (drag.kind === 'rotate') {
            if (this.grid.hasLockedCells(target.image.id) || drag.rotation === undefined) return;
            if (drag.rotation !== drag.startRotation) void this.change('rotation', drag.rotation);
        }
    }

    moveWithKeys(event) {
        const direction = directions[event.key];
        if (!direction || event.altKey || event.ctrlKey || event.metaKey || this.pending || this.drag) return;
        const target = this.target();
        if (!target || !this.canMove(target)) return;
        event.preventDefault();
        const step = (event.shiftKey ? 16 : 4) / this.planner.zoom;
        this.moveCrop(this.grid, target, this.moveOrigin(target), { x: direction[0] * step, y: direction[1] * step });
        this.onChange();
    }

    previewRect(target, nominal, cell = target.cell, sourceSize = null) {
        const { hexSize, orientation, gap, stagger } = this.grid.config;
        const center = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
        const { x, y } = this.planner.worldToScreen(center.x, center.y);
        const { width, height } = sourceSize ?? (target.image.rotatedCanvas ?? target.image);
        const crop = cell.cropRegion ?? { x: 0, y: 0, w: width, h: height };
        const drawW = nominal.width * this.planner.zoom;
        const drawH = nominal.height * this.planner.zoom;
        return {
            x: x - drawW / 2 - crop.x * drawW / crop.w,
            y: y - drawH / 2 - crop.y * drawH / crop.h,
            width: width * drawW / crop.w,
            height: height * drawH / crop.h
        };
    }

    getTransformBox(target, nominal, cell = target.cell, { rotation = null, sourceSize = null } = {}) {
        const rect = this.previewRect(target, nominal, cell, sourceSize);
        const angleDeg = rotation ?? (target.image.rotation ?? 0);
        const rad = (angleDeg * Math.PI) / 180;
        const rotSize = sourceSize ?? (target.image.rotatedCanvas ?? target.image);
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        const obW = target.image.width * (rect.width / rotSize.width);
        const obH = target.image.height * (rect.height / rotSize.height);
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const toScreen = (lx, ly) => ({ x: cx + lx * cos - ly * sin, y: cy + lx * sin + ly * cos });

        const cornerDefs = [
            ['nw', -obW / 2, -obH / 2],
            ['ne', obW / 2, -obH / 2],
            ['se', obW / 2, obH / 2],
            ['sw', -obW / 2, obH / 2]
        ];
        const corners = cornerDefs.map(([id, lx, ly]) => {
            const pt = toScreen(lx, ly);
            const dx = pt.x - cx;
            const dy = pt.y - cy;
            const len = Math.hypot(dx, dy) || 1;
            return { id, x: pt.x, y: pt.y, nx: dx / len, ny: dy / len, angle: Math.atan2(dy, dx) };
        });

        const canvasW = this.planner.canvas.width;
        const canvasH = this.planner.canvas.height;
        const knobDist = 28;
        const edgeDefs = [
            [0, -obH / 2],
            [0, obH / 2],
            [obW / 2, 0],
            [-obW / 2, 0]
        ];
        const candidates = edgeDefs.map(([lx, ly]) => {
            const stem = toScreen(lx, ly);
            const dx = stem.x - cx;
            const dy = stem.y - cy;
            const len = Math.hypot(dx, dy) || 1;
            const nx = dx / len;
            const ny = dy / len;
            return { stemX: stem.x, stemY: stem.y, x: stem.x + nx * knobDist, y: stem.y + ny * knobDist, nx, ny };
        });
        let rotateKnob = candidates.find(k =>
            k.x >= 16 && k.x <= canvasW - 16 && k.y >= 16 && k.y <= canvasH - 16
        );
        if (!rotateKnob) {
            // When the photo fills or overflows the viewport, keep the rotation handle reachable inside the top edge.
            const top = candidates[0];
            const clampedStemX = clamp(top.stemX, 20, Math.max(20, canvasW - 20));
            const clampedStemY = clamp(top.stemY, 6, Math.max(6, canvasH - 40));
            rotateKnob = {
                stemX: clampedStemX,
                stemY: clampedStemY,
                x: clamp(clampedStemX, 20, Math.max(20, canvasW - 20)),
                y: clamp(clampedStemY + 24, 20, Math.max(20, canvasH - 20)),
                nx: 0,
                ny: 1
            };
        }

        return { rect, center: { x: cx, y: cy }, obW, obH, rad, angleDeg, corners, rotateKnob };
    }

    hitsPreview(clientX, clientY) {
        const target = this.target();
        if (!target) return false;
        const { hexSize, orientation } = this.grid.config;
        const preview = this.previewRect(target, HexMath.getHexDimensions(hexSize, orientation));
        const rect = this.planner.canvas.getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        return x >= preview.x && x <= preview.x + preview.width && y >= preview.y && y <= preview.y + preview.height;
    }

    draw(ctx, nominal) {
        const target = this.target();
        if (!target) {
            this.close();
            return null;
        }
        const draft = this.drag?.draft;
        const cell = draft?.cells.get(target.key) ?? target.cell;
        const liveRotation = this.drag?.kind === 'rotate' && this.drag.rotation !== undefined
            ? {
                img: target.image,
                angleDeg: this.drag.rotation,
                angleRad: (this.drag.rotation * Math.PI) / 180,
                rotW: this.drag.rotSize.width,
                rotH: this.drag.rotSize.height
            }
            : null;
        const box = this.getTransformBox(
            target,
            nominal,
            cell,
            liveRotation ? { rotation: liveRotation.angleDeg, sourceSize: { width: liveRotation.rotW, height: liveRotation.rotH } } : {}
        );

        ctx.save();
        ctx.globalAlpha = 0.35;
        if (liveRotation) {
            ctx.translate(box.center.x, box.center.y);
            ctx.rotate(liveRotation.angleRad);
            ctx.drawImage(target.image.imgElement, -box.obW / 2, -box.obH / 2, box.obW, box.obH);
        } else {
            ctx.drawImage(this.processor.getRotatedCanvasOrImage(target.image), box.rect.x, box.rect.y, box.rect.width, box.rect.height);
        }
        ctx.restore();

        this.placeTools(target);
        return { ...target, draft, box, liveRotation };
    }

    drawHandles(ctx, _nominal, photo) {
        if (!photo?.box) return;
        const { box } = photo;
        const locked = this.grid.hasLockedCells(photo.image.id);

        ctx.save();
        ctx.beginPath();
        box.corners.forEach((corner, index) => (index === 0 ? ctx.moveTo(corner.x, corner.y) : ctx.lineTo(corner.x, corner.y)));
        ctx.closePath();
        if (locked) {
            ctx.strokeStyle = 'rgba(152, 161, 178, 0.5)';
            ctx.lineWidth = 1.2;
            ctx.setLineDash([5, 4]);
            ctx.stroke();
            ctx.restore();
            return;
        }

        ctx.strokeStyle = 'rgba(88, 166, 255, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Rotation stem & knob
        const knob = box.rotateKnob;
        const knobActive = this.drag?.kind === 'rotate' || this.hoveredHandle === 'knob';
        ctx.beginPath();
        ctx.moveTo(knob.stemX, knob.stemY);
        ctx.lineTo(knob.x, knob.y);
        ctx.strokeStyle = 'rgba(88, 166, 255, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
        ctx.shadowBlur = 4;
        ctx.beginPath();
        ctx.arc(knob.x, knob.y, 7, 0, Math.PI * 2);
        ctx.fillStyle = knobActive ? '#58a6ff' : '#f8fafc';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = knobActive ? '#f8fafc' : '#58a6ff';
        ctx.stroke();
        ctx.restore();

        // 4 corner scale handles
        const size = 9;
        for (const corner of box.corners) {
            const active = (this.drag?.kind === 'zoom' && this.drag.handleId === corner.id) || this.hoveredHandle === corner.id;
            ctx.save();
            ctx.translate(corner.x, corner.y);
            ctx.rotate(box.rad);
            ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
            ctx.shadowBlur = 4;
            ctx.beginPath();
            if (typeof ctx.roundRect === 'function') ctx.roundRect(-size / 2, -size / 2, size, size, 2);
            else ctx.rect(-size / 2, -size / 2, size, size);
            ctx.fillStyle = active ? '#58a6ff' : '#f8fafc';
            ctx.fill();
            ctx.lineWidth = 1.8;
            ctx.strokeStyle = active ? '#f8fafc' : '#58a6ff';
            ctx.stroke();
            ctx.restore();
        }

        // Pivot indicator & live HUD readout during corner-zoom or rotate drag
        if (this.drag && (this.drag.kind === 'zoom' || this.drag.kind === 'rotate')) {
            const { pivot, cursor, hudText, snapped } = this.drag;
            if (this.drag.kind === 'rotate' && cursor) {
                ctx.save();
                ctx.setLineDash([4, 3]);
                ctx.strokeStyle = 'rgba(88, 166, 255, 0.5)';
                ctx.lineWidth = 1.2;
                ctx.beginPath();
                ctx.moveTo(pivot.x, pivot.y);
                ctx.lineTo(cursor.x, cursor.y);
                ctx.stroke();
                ctx.restore();
            }

            ctx.beginPath();
            ctx.arc(pivot.x, pivot.y, 4, 0, Math.PI * 2);
            ctx.fillStyle = '#58a6ff';
            ctx.fill();
            ctx.lineWidth = 1.5;
            ctx.strokeStyle = '#0d0e11';
            ctx.stroke();

            if (hudText && cursor) {
                ctx.save();
                ctx.font = '600 12px Inter, sans-serif';
                const textW = ctx.measureText(hudText).width;
                const padX = 8;
                const pillW = textW + padX * 2;
                const pillH = 24;
                const hx = clamp(cursor.x + 14, 8, this.planner.canvas.width - pillW - 8);
                const hy = clamp(cursor.y - 30, 8, this.planner.canvas.height - pillH - 8);
                ctx.fillStyle = 'rgba(22, 24, 29, 0.92)';
                ctx.strokeStyle = snapped ? '#58a6ff' : 'rgba(255, 255, 255, 0.18)';
                ctx.lineWidth = 1.2;
                ctx.beginPath();
                if (typeof ctx.roundRect === 'function') ctx.roundRect(hx, hy, pillW, pillH, 6);
                else ctx.rect(hx, hy, pillW, pillH);
                ctx.fill();
                ctx.stroke();
                ctx.fillStyle = '#eceef2';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(hudText, hx + pillW / 2, hy + pillH / 2);
                ctx.restore();
            }
        }

        ctx.restore();
    }

    placeTools(target) {
        const locked = this.grid.hasLockedCells(target.image.id);
        const message = this.error ? i18n.t('photo_change_failed') : locked ? i18n.t('photo_locked') : '';
        this.message.hidden = !message;
        if (this.message.textContent !== message) this.message.textContent = message;
        this.moveButton.disabled = !this.canMove(target);
        const adjustingHandle = this.drag?.kind === 'zoom' || this.drag?.kind === 'rotate';
        for (const [field, input] of Object.entries(this.inputs)) {
            input.disabled = locked;
            if (!adjustingHandle && (this.displayed !== this.selection || (!this.pending && document.activeElement !== input))) {
                input.value = String(this.value(field, target));
            }
        }
        for (const button of this.steppers) {
            const atZoomLimit = button.dataset.photoField === 'zoom' &&
                this.value('zoom', target) === (Number(button.dataset.photoStep) < 0 ? 100 : 500);
            button.disabled = locked || atZoomLimit;
        }
        this.displayed = this.selection;
        this.tools.hidden = false;
        if (adjustingHandle) return;

        const { canvas } = this.planner;
        const { minX, minY, maxX, maxY } = HexMath.getPolygonBounds(this.grid.getCellVertices(target.cell));
        const anchor = this.planner.worldToScreen((minX + maxX) / 2, minY);
        const bottom = this.planner.worldToScreen(minX, maxY).y;
        const w = this.tools.offsetWidth;
        const h = this.tools.offsetHeight;
        const margin = 8;
        const x = clamp(anchor.x - w / 2, margin, canvas.width - w - margin);
        const bottomEdge = canvas.height - h - margin;
        const below = bottom + margin;
        const above = anchor.y - h - margin;
        const nearby = below <= bottomEdge || canvas.height - bottom >= anchor.y ? [below, above] : [above, below];
        const positions = [...nearby, bottomEdge, margin].map(y => clamp(y, margin, bottomEdge));

        // Keep the centers of hexes and add-neighbor buttons reachable when there is room.
        const { hexSize, orientation, gap, stagger } = this.grid.config;
        const hotspots = [...this.grid.getActiveCells(), ...(this.planner.gridEditor?.candidates.values() ?? [])]
            .map(cell => {
                const center = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
                return this.planner.worldToScreen(center.x, center.y);
            })
            .filter(point => point.x >= x - margin && point.x <= x + w + margin);
        let bestY = positions[0];
        let fewestCovered = Infinity;
        for (const y of positions) {
            const covered = hotspots.filter(point => point.y >= y - margin && point.y <= y + h + margin).length;
            if (covered >= fewestCovered) continue;
            bestY = y;
            fewestCovered = covered;
            if (!covered) break;
        }
        this.tools.style.transform = `translate(${Math.round(x)}px, ${Math.round(bestY)}px)`;
    }
}
