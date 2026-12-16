import HexMath from './hex-math.js';
import { cellKey } from './grid-topology.js';
import { i18n } from './i18n.js';
import { snapAxis } from './image-snap.js';

const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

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

    beginDrag(event) {
        if (event.button !== 0 || !event.isPrimary || this.drag || this.pending) return false;
        const target = this.target();
        if (!target || !this.canMove(target)) return false;
        this.drag = {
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

    cancelDrag() {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        if (drag.element.hasPointerCapture(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
        this.tools.classList.remove('dragging');
        this.planner.canvas.style.cursor = '';
        this.planner.scheduleRender();
    }

    endDrag(event, cancelled = false) {
        const drag = this.drag;
        if (drag?.pointerId !== event.pointerId) return;
        this.cancelDrag();
        if (cancelled || !drag.draft || drag.cells !== this.grid.cells || drag.config !== this.grid.config) return;
        const target = this.target();
        if (!target || target.cell !== drag.target.cell || target.mode !== drag.target.mode || !this.canMove(target)) return;
        this.moveCrop(this.grid, target, drag.origin, drag.delta);
        this.onChange();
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

    previewRect(target, nominal, cell = target.cell) {
        const { hexSize, orientation, gap, stagger } = this.grid.config;
        const center = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
        const { x, y } = this.planner.worldToScreen(center.x, center.y);
        const { width, height } = target.image.rotatedCanvas ?? target.image;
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
        const rect = this.previewRect(target, nominal, cell);
        ctx.save();
        ctx.globalAlpha = 0.35;
        ctx.drawImage(this.processor.getRotatedCanvasOrImage(target.image), rect.x, rect.y, rect.width, rect.height);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#9dc9ee99';
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
        ctx.restore();

        this.placeTools(target);
        return { ...target, draft };
    }

    placeTools(target) {
        const locked = this.grid.hasLockedCells(target.image.id);
        const message = this.error ? i18n.t('photo_change_failed') : locked ? i18n.t('photo_locked') : '';
        this.message.hidden = !message;
        if (this.message.textContent !== message) this.message.textContent = message;
        this.moveButton.disabled = !this.canMove(target);
        for (const [field, input] of Object.entries(this.inputs)) {
            input.disabled = locked;
            if (this.displayed !== this.selection || (!this.pending && document.activeElement !== input)) {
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
