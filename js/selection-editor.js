import HexMath from './hex-math.js';
import { cellKey, toAxial, toOffset } from './grid-topology.js';
import { assignTiles, autoPhotoAssignments, bulkEdit, copyTiles, pasteTiles, readingOrder } from './grid-edits.js';
import { mm, sizeText } from './print-report.js';
import { i18n } from './i18n.js';

const byId = id => document.getElementById(id);
const key = cell => cellKey(cell.q, cell.r);
const center = (cell, { hexSize, orientation, gap, stagger }) => HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);

export default class SelectionEditor {
    constructor({ grid, planner, library, canEdit, onCommit, setGridMode }) {
        Object.assign(this, { grid, planner, library, canEdit, onCommit, setGridMode });
        this.processor = library.processor;
        this.keys = new Set();
        this.root = byId('selection-tools');
        this.toggle = byId('btn-multiselect');
        this.actions = byId('btn-selection-actions');
        this.photo = byId('edit-photo');
        this.apply = byId('btn-edit-apply');
        this.cancel = byId('btn-edit-cancel');
        this.assignToggle = byId('btn-edit-pick-photo');
        this.message = byId('edit-preview-status');
        this.destination = byId('edit-paste-location');
        this.column = byId('edit-paste-column');
        this.row = byId('edit-paste-row');
        this.snap = byId('chk-image-snap');
        this.planner.selectionEditor = this;
        this.toggle.addEventListener('click', () => {
            if (!canEdit()) return;
            setGridMode();
            this.multi = !this.multi;
            if (this.multi) this.root.open = true;
            this.render();
            planner.canvas.focus({ preventScroll: true });
        });
        this.assignToggle.addEventListener('click', () => {
            if (!canEdit()) return;
            if (!this.photo.value) { this.show('edit_choose_photo'); return; }
            if (this.library.mode === 'single') { this.library.setActive(this.photo.value); return; }
            setGridMode();
            this.assigning = !this.assigning;
            this.cancelPreview();
            this.show(this.assigning ? 'edit_photo_click_help' : null);
            planner.canvas.focus({ preventScroll: true });
            this.render();
        });
        this.actions.addEventListener('click', () => {
            this.root.open = true;
            this.root.querySelector('summary').focus();
            this.root.scrollIntoView({ block: 'nearest' });
        });
        byId('btn-edit-clear').addEventListener('click', () => {
            this.clear();
            this.planner.gridEditor.setSelection(null);
        });
        byId('btn-edit-copy').addEventListener('click', () => this.copy());
        byId('btn-edit-paste').addEventListener('click', () => this.startPaste());
        byId('btn-edit-auto-photo').addEventListener('click', () => this.autoFill());
        for (const id of ['edit-photo', 'edit-photo-scope', 'edit-photo-overwrite']) {
            byId(id).addEventListener('change', () => { if (!this.pasting) this.cancelPreview(); });
        }
        byId('hex-shape-editor').addEventListener('input', () => { if (!this.pasting) this.cancelPreview(); });
        for (const button of this.root.querySelectorAll('[data-bulk-edit]')) {
            button.addEventListener('click', () => this.previewOperation(button.dataset.bulkEdit));
        }
        for (const input of [this.column, this.row]) input.addEventListener('input', () => this.checkPaste());
        this.apply.addEventListener('click', () => { if (this.preview?.draft) this.commit(this.preview); });
        this.cancel.addEventListener('click', () => { this.cancelPreview(); this.render(); });
        planner.canvas.addEventListener('tilefocus', () => this.render());
        this.root.addEventListener('toggle', () => { if (this.root.open) this.render(); });
        document.addEventListener('languagechange', () => { this.render(); this.renderMessage(); });
    }

    get explicitCells() { return readingOrder([...this.keys].map(key => this.grid.cells.get(key)).filter(Boolean)); }

    get cells() {
        if (this.keys.size || this.multi) return this.explicitCells;
        const current = this.planner.getSelectedCell();
        return current ? [current] : [];
    }

    onChange() {
        this.keys = new Set([...this.keys].filter(key => this.grid.cells.has(key)));
        if (this.anchor && !this.grid.getCell(this.anchor.q, this.anchor.r)) this.anchor = null;
        this.cancelPreview();
        this.render();
    }

    remapOrientation(previousOrientation) {
        const remap = (q, r) => {
            const { col, row } = toOffset(q, r, previousOrientation);
            return toAxial(col, row, this.grid.config.orientation);
        };
        this.keys = new Set([...this.keys].map(value => key(remap(...value.split(',').map(Number)))));
        if (this.anchor) {
            const { q, r } = remap(this.anchor.q, this.anchor.r);
            this.anchor = this.grid.getCell(q, r) ?? null;
        }
    }

    clear() {
        this.keys.clear();
        this.anchor = null;
        this.pointer = null;
        this.assigning = false;
        this.cancelPreview();
        this.render();
    }

    render() {
        this.toggle.setAttribute('aria-pressed', String(Boolean(this.multi)));
        this.toggle.classList.toggle('active', Boolean(this.multi));
        this.assignToggle.setAttribute('aria-pressed', String(Boolean(this.assigning)));
        this.assignToggle.classList.toggle('active', Boolean(this.assigning));
        const cells = this.cells;
        this.actions.hidden = !cells.length;
        const bounds = this.grid.getBoundingBoxOfCells(cells);
        const [first, last] = [cells[0], cells.at(-1)];
        const a = first && center(first, this.grid.config), b = last && center(last, this.grid.config);
        const separation = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
        const selected = i18n.t('edit_selection', { count: cells.length, size: sizeText(bounds) });
        byId('edit-selection-count').textContent = cells.length > 1
            ? `${selected} · ${i18n.t('edit_spacing', { from: first.label, to: last.label, mm: mm(separation) })}`
            : selected;
        byId('planner-selection-count').textContent = this.keys.size ? i18n.t('edit_count', { count: this.keys.size }) : '';
        byId('btn-edit-paste').ariaDisabled = String(!this.clipboard);
        const restore = this.root.querySelector('[data-bulk-edit="restore"]');
        restore.hidden = this.library.mode !== 'single' || !cells.some(cell => cell.skipArtwork);
        if (this.root.open) {
            const previous = this.photo.value;
            const images = this.processor.getAllImages();
            this.photo.replaceChildren(new Option(i18n.t('select_image_placeholder'), ''),
                ...images.map(({ name, id }) => new Option(name, id)));
            if (images.some(image => image.id === previous)) this.photo.value = previous;
        }
        this.planner.scheduleRender();
    }

    show(message, params = {}, warnings = []) {
        this.notice = { message, params, warnings };
        this.renderMessage();
    }

    renderMessage() {
        if (!this.notice?.message) { this.message.replaceChildren(); return; }
        const { message, params, warnings } = this.notice;
        this.message.replaceChildren(i18n.t(message, params));
        if (!warnings.length) return;
        const list = document.createElement('ul');
        for (const warning of warnings) {
            const li = document.createElement('li');
            li.textContent = i18n.t(warning);
            list.append(li);
        }
        this.message.append(list);
    }

    cancelPreview() {
        this.preview = null;
        this.destination.hidden = this.apply.hidden = this.cancel.hidden = true;
        this.pasting = false;
        this.show(null);
    }

    setPreview(result, message, params) {
        this.preview = result;
        this.apply.hidden = !result.draft;
        this.cancel.hidden = !result.draft && !this.pasting;
        this.show(result.error ?? message, params, result.warnings);
        this.planner.scheduleRender();
    }

    commit(result) {
        if (!this.canEdit() || !result.draft) return;
        const adopt = () => {
            this.grid.adopt(result.draft);
            return true;
        };
        if (result.geometry || result.coordinates) this.planner.gridEditor.keepPosition(adopt);
        else adopt();
        if (result.coordinates) this.keys = new Set(result.coordinates.map(key));
        this.cancelPreview();
        this.onCommit(result);
        this.show('edit_applied');
        this.render();
    }

    previewOperation(action) {
        if (!this.canEdit()) return;
        this.cancelPreview();
        const cells = this.cells;
        const result = bulkEdit(this.grid, this.processor, cells, action, {
            shape: this.planner.gridEditor.readDraft(), image: this.photo.value, mode: this.library.mode
        });
        Object.assign(result, {
            geometry: action === 'remove' || action === 'shape',
            remap: action === 'remove' || action === 'shape' && result.warnings?.includes('edit_removed_seam')
        });
        this.setPreview(result, `edit_confirm_${action}`, { count: cells.length, cells: cellNames(cells) });
    }

    autoFill() {
        if (!this.canEdit()) return;
        this.cancelPreview();
        if (this.library.mode === 'single') { this.show('edit_auto_modes'); return; }
        const cells = byId('edit-photo-scope').value === 'selection' ? this.cells : this.grid.getActiveCells();
        const { choices, extra, unfilled } = autoPhotoAssignments(this.processor.getAllImages(), cells,
            byId('edit-photo-overwrite').checked);
        if (!choices.length) { this.show('edit_auto_empty'); return; }
        const draft = this.grid.clone();
        for (const { cell, image } of choices) assignTiles(draft, this.processor, [draft.getCell(cell.q, cell.r)], image.id, this.library.mode);
        this.setPreview({ draft }, 'edit_auto_preview', {
            count: choices.length, extra, unfilled,
            pairs: choices.slice(0, 5).map(({ cell, image }) => `${cell.label} → ${image.name}`).join(', ') +
                (choices.length > 5 ? '…' : '')
        });
    }

    copy() {
        if (!this.canEdit()) return;
        this.cancelPreview();
        const cells = this.cells;
        if (!cells.length) { this.show('edit_select_first'); return; }
        this.clipboard = copyTiles(this.grid, cells, this.library.mode);
        this.show('edit_copied', { count: cells.length }, this.clipboard.warnings);
        this.render();
    }

    startPaste() {
        if (!this.canEdit() || !this.clipboard) return;
        this.cancelPreview();
        this.setGridMode();
        this.pasting = true;
        this.assigning = false;
        this.destination.hidden = false;
        const { col, row } = this.clipboard.cells[0];
        this.setDestination(col + 1, row);
        this.column.focus();
    }

    setDestination(col, row) {
        this.column.value = String(col + 1);
        this.row.value = String(row + 1);
        this.checkPaste();
    }

    checkPaste() {
        const { valueAsNumber: col } = this.column, { valueAsNumber: row } = this.row;
        if (!Number.isInteger(col) || !Number.isInteger(row)) {
            this.setPreview({ error: 'edit_copy_limit' });
            return;
        }
        const result = pasteTiles(this.grid, this.clipboard, toAxial(col - 1, row - 1, this.grid.config.orientation),
            this.processor, this.library.mode);
        this.setPreview(result, 'edit_paste_confirm', { count: this.clipboard.cells.length });
    }

    assignAt(cell, imageId, { expandSpan = true } = {}) {
        if (!this.canEdit() || !cell?.enabled || !this.processor.getImage(imageId)) return;
        if (this.library.mode === 'single') return;
        const targets = this.library.mode === 'span' && expandSpan ?
            [cell, ...this.grid.getActiveCells().filter(other => other !== cell && other.imageId === imageId)] : [cell];
        const result = bulkEdit(this.grid, this.processor, targets, 'photo', { image: imageId, mode: this.library.mode });
        if (result.error) {
            this.root.open = true;
            this.show(result.error);
            return;
        }
        this.commit(result);
    }

    pointerDown(event) {
        if (this.planner.interactionMode !== 'grid' || !this.canEdit() || event.button !== 0 || !event.isPrimary) return false;
        const point = this.point(event);
        if (this.assigning || this.pasting || this.multi || event.shiftKey || event.ctrlKey || event.metaKey) {
            const current = this.planner.getSelectedCell();
            if (!this.multi && !this.keys.size && current && !this.assigning && !this.pasting) this.keys.add(key(current));
            if (event.shiftKey && !this.anchor) this.anchor = current;
            this.pointer = { start: point, end: point, x: event.clientX, y: event.clientY,
                id: event.pointerId, range: event.shiftKey, toggle: event.ctrlKey || event.metaKey };
            event.preventDefault();
            this.planner.canvas.setPointerCapture?.(event.pointerId);
            this.planner.canvas.focus({ preventScroll: true });
            return true;
        }
        if (this.keys.size) this.clear();
        return false;
    }

    point(event) {
        const rect = this.planner.canvas.getBoundingClientRect();
        return this.planner.screenToWorld(event.clientX - rect.left, event.clientY - rect.top);
    }

    pointerMove(event) {
        if (event.pointerId !== this.pointer?.id) return false;
        this.pointer.end = this.point(event);
        this.pointer.dragging = Math.hypot(event.clientX - this.pointer.x, event.clientY - this.pointer.y) > 5;
        this.planner.scheduleRender();
        return true;
    }

    pointerUp(event, cancelled = false) {
        const pointer = this.pointer;
        if (!pointer || event.pointerId !== pointer.id) return;
        this.pointer = null;
        this.planner.scheduleRender();
        if (cancelled || !this.canEdit() || this.planner.interactionMode !== 'grid') return;
        const point = this.point(event);
        const cell = this.grid.getCellAtPoint(point);
        if (this.pasting) {
            const { hexSize, orientation, gap, stagger } = this.grid.config;
            const { q, r } = HexMath.pixelToAxial(point.x, point.y, hexSize, orientation, gap, stagger);
            const { col, row } = toOffset(q, r, orientation);
            this.setDestination(col, row);
        } else if (this.assigning) {
            this.assignAt(cell, this.photo.value);
        } else if (pointer.dragging) {
            this.selectRect(pointer.start, point, pointer.range || pointer.toggle);
        } else if (cell) {
            if (pointer.range && this.anchor) this.selectRect(center(this.anchor, this.grid.config), center(cell, this.grid.config), true);
            else this.toggleCell(cell);
            this.planner.gridEditor.setSelection(cell);
        }
    }

    selectRect(a, b, extend) {
        if (this.preview && !this.pasting) this.cancelPreview();
        if (!extend) this.keys.clear();
        for (const cell of this.grid.getActiveCells()) {
            const { x, y } = center(cell, this.grid.config);
            if (x >= Math.min(a.x, b.x) - 1e-6 && x <= Math.max(a.x, b.x) + 1e-6 &&
                y >= Math.min(a.y, b.y) - 1e-6 && y <= Math.max(a.y, b.y) + 1e-6) this.keys.add(key(cell));
        }
        this.anchor = this.explicitCells[0] ?? null;
        if (this.anchor && !this.planner.getSelectedCell()) this.planner.gridEditor.setSelection(this.anchor);
        this.root.open = true;
        this.render();
    }

    toggleCell(cell) {
        if (this.preview && !this.pasting) this.cancelPreview();
        if (this.keys.has(key(cell))) this.keys.delete(key(cell));
        else this.keys.add(key(cell));
        this.anchor = cell;
        this.root.open = true;
        this.render();
    }

    keyboard(event, current) {
        if (!this.canEdit() || this.planner.interactionMode !== 'grid') return false;
        if (event.key === 'Escape' && (this.keys.size || this.assigning || this.pasting || this.preview)) {
            this.clear();
            this.planner.gridEditor.setSelection(null);
            return true;
        }
        if (event.key === 'Delete' && this.keys.size) {
            this.root.open = true;
            this.previewOperation('remove');
            if (!this.apply.hidden) this.apply.focus();
            return true;
        }
        if (!current || ![' ', 'Enter'].includes(event.key)) return false;
        if (this.assigning) this.assignAt(current, this.photo.value);
        else if (this.multi || event.ctrlKey || event.metaKey) this.toggleCell(current);
        else return false;
        return true;
    }

    drawOverlay(ctx) {
        if (this.planner.interactionMode !== 'grid') return;
        const pointer = this.pointer;
        ctx.save();
        ctx.lineWidth = 2;
        if (pointer?.dragging && !this.assigning && !this.pasting) {
            const a = this.planner.worldToScreen(pointer.start.x, pointer.start.y);
            const b = this.planner.worldToScreen(pointer.end.x, pointer.end.y);
            ctx.fillStyle = '#38bdf833';
            ctx.strokeStyle = '#38bdf8';
            ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
            ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
        }
        if (this.pasting && this.preview?.coordinates) {
            ctx.setLineDash([6, 4]);
            ctx.strokeStyle = this.preview.error ? '#ff6675' : '#4ade80';
            for (const coordinates of this.preview.coordinates) {
                const cell = this.preview.draft?.getCell(coordinates.q, coordinates.r) ?? coordinates;
                const vertices = HexMath.getCellVertices(cell, this.grid.config);
                if (!vertices.length) continue;
                ctx.beginPath();
                vertices.forEach(({ x, y }, i) => {
                    const point = this.planner.worldToScreen(x, y);
                    ctx[i ? 'lineTo' : 'moveTo'](point.x, point.y);
                });
                ctx.closePath();
                ctx.stroke();
            }
        }
        ctx.restore();
    }
}

function cellNames(cells) {
    const text = cells.slice(0, 8).map(cell => cell.label).join(', ');
    return cells.length > 8 ? text + '…' : text;
}
