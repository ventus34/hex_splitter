import HexMath from './hex-math.js';
import { cellKey } from './grid-topology.js';
import { getCellSideCutDepth, getCornerSeamSide, getSplitCellParts, oppositeSide, withSideCutDepth } from './corner-seams.js';
import { i18n } from './i18n.js';

export default class GridEditor {
    constructor({ grid, planner, canEdit, onChange, onDownloadHex }) {
        this.grid = grid;
        this.planner = planner;
        this.canEdit = canEdit;
        this.onChange = onChange;
        this.onDownloadHex = onDownloadHex;
        this.candidates = new Map();
        this.selected = null;
        this.root = document.getElementById('hex-editor');
        this.fields = document.getElementById('hex-editor-fields');
        this.title = document.getElementById('hex-editor-title');
        this.neighbors = document.getElementById('hex-neighbor-actions');
        this.details = document.getElementById('hex-shape-editor');
        this.firstButton = document.getElementById('btn-first-hex');
        this.downloadButton = document.getElementById('btn-download-hex');
        this.removeButton = document.getElementById('btn-remove-hex');
        this.shapeMode = document.getElementById('hex-shape-mode');
        this.halfField = document.getElementById('hex-half-side-field');
        this.halfSide = document.getElementById('hex-half-side');
        this.cuts = document.getElementById('hex-cut-depths');
        this.splitFields = document.getElementById('hex-split-fields');
        this.splitAxis = document.getElementById('hex-split-axis');
        this.splitPosMm = document.getElementById('hex-split-pos-mm');
        this.splitPosPct = document.getElementById('hex-split-pos-pct');
        this.splitTrimMm = document.getElementById('hex-split-trim-mm');
        this.preview = document.getElementById('hex-shape-preview');
        this.status = document.getElementById('hex-shape-status');
        this.applyButton = document.getElementById('btn-apply-hex-shape');
        this.seamEditor = document.getElementById('hex-seam-editor');
        this.seamNeighbor = document.getElementById('hex-seam-neighbor');
        this.seamDepthMm = document.getElementById('hex-seam-depth-mm');
        this.seamDepthPct = document.getElementById('hex-seam-depth-pct');
        this.seamStatus = document.getElementById('hex-seam-status');
        this.applySeamButton = document.getElementById('btn-apply-hex-seam');
        this.removeSeamButton = document.getElementById('btn-remove-hex-seam');

        for (let side = 0; side < 6; side++) {
            this.halfSide.add(new Option(String(side + 1), String(side)));
            const label = document.createElement('label');
            const name = document.createElement('span');
            name.textContent = String(side + 1);
            const input = document.createElement('input');
            Object.assign(input, { type: 'number', min: '0', step: 'any', value: '0', className: 'form-input' });
            label.append(name, input);
            this.cuts.append(label);
        }
        this.depths = [...this.cuts.querySelectorAll('input')];
        this.firstButton.addEventListener('click', () => {
            if (this.grid.cells.size === 0 && this.add(0, 0)) this.planner.canvas.focus();
        });
        this.downloadButton?.addEventListener('click', () => {
            if (this.selected) this.onDownloadHex?.(this.selected);
        });
        this.removeButton.addEventListener('click', () => this.remove());
        this.applyButton.addEventListener('click', () => this.applyShape());
        this.details.addEventListener('input', () => this.updateDraft());
        this.details.addEventListener('toggle', () => {
            if (this.details.open && this.selected) this.updateDraft();
        });
        this.splitPosMm?.addEventListener('input', () => this.syncSplitPercentFromMm());
        this.splitPosPct?.addEventListener('input', () => this.syncSplitMmFromPercent());
        this.seamNeighbor?.addEventListener('change', () => {
            this.loadSeamDepth();
            this.updateSeamDraft();
        });
        this.seamDepthMm?.addEventListener('input', () => {
            this.syncSeamPercentFromMm();
            this.updateSeamDraft();
        });
        this.seamDepthPct?.addEventListener('input', () => {
            this.syncSeamMmFromPercent();
            this.updateSeamDraft();
        });
        this.applySeamButton?.addEventListener('click', () => this.applySeam());
        this.removeSeamButton?.addEventListener('click', () => this.removeSeam());
        this.seamEditor?.addEventListener('toggle', () => {
            if (this.seamEditor.open && this.selected) this.updateSeamDraft();
        });
        document.addEventListener('languagechange', () => this.refresh());
        this.planner.gridEditor = this;
    }

    setSelection(cell, { focusCanvas = false } = {}) {
        this.planner.selectedCellKey = cell ? cellKey(cell.q, cell.r) : null;
        this.planner.hoveredCellKey = this.planner.selectedCellKey;
        if (cell) document.getElementById('planner-live-status').textContent = i18n.t('selected_hex', { code: cell.label });
        this.refresh();
        if (this.planner.fitView) this.planner.centerGrid();
        this.planner.scheduleRender();
        this.planner.canvas.dispatchEvent(new Event('tilefocus'));
        if (focusCanvas) this.planner.canvas.focus({ preventScroll: true });
    }

    refresh() {
        const editingGrid = this.planner.interactionMode === 'grid';
        const previous = this.selected;
        this.selected = editingGrid ? this.planner.getSelectedCell() : null;
        const empty = editingGrid && this.grid.cells.size === 0;
        this.root.classList.toggle('hidden', !this.selected && !empty);
        this.fields.classList.toggle('hidden', !this.selected);
        this.firstButton.classList.toggle('hidden', !empty);
        this.candidates = new Map();
        if (!this.selected) return;

        if (this.downloadButton) {
            this.downloadButton.disabled = !this.selected.imageId || !this.onDownloadHex;
        }
        this.removeButton.disabled = !this.canEdit() || this.grid.shapeEditBlocked(this.selected);
        this.title.textContent = i18n.t('selected_hex', { code: this.selected.label });
        const neighbors = this.grid.getAvailableNeighbors(this.selected);
        this.candidates = new Map(neighbors.map(cell => [cellKey(cell.q, cell.r), cell]));
        this.neighbors.replaceChildren(...neighbors.map(cell => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-secondary btn-sm';
            button.textContent = `+ ${cell.label}`;
            button.setAttribute('aria-label', i18n.t('add_neighbor', { code: cell.label }));
            button.addEventListener('click', () => {
                if (this.add(cell.q, cell.r)) this.planner.canvas.focus({ preventScroll: true });
            });
            return button;
        }));
        this.depths.forEach((input, side) => input.setAttribute('aria-label', i18n.t('cut_depth', { side: side + 1 })));
        this.refreshSplitAxisOptions();
        if (previous !== this.selected) this.loadShape();
        this.updateDraft();
        this.refreshSeamUI(previous === this.selected);
    }

    refreshSplitAxisOptions() {
        if (!this.splitAxis) return;
        const previous = this.splitAxis.value;
        const orientation = this.grid.config.orientation;
        const options = [0, 1, 2].map(axis => {
            const pair = `${axis + 1} / ${axis + 4}`;
            if (orientation === 'pointy-top' && axis === 2) {
                return [String(axis), i18n.t('split_axis_vertical', { pair })];
            }
            if (orientation === 'flat-top' && axis === 1) {
                return [String(axis), i18n.t('split_axis_horizontal', { pair })];
            }
            return [String(axis), i18n.t('split_axis_pair', { pair })];
        });
        this.splitAxis.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
        if (previous !== '' && options.some(([value]) => value === previous)) {
            this.splitAxis.value = previous;
        } else {
            this.splitAxis.value = orientation === 'flat-top' ? '1' : '2';
        }
    }

    keepPosition(change) {
        const before = this.grid.getBoundingBoxMm();
        if (!change()) return false;
        const after = this.grid.getBoundingBoxMm();
        if (before.width && after.width) {
            this.planner.panX += (after.minX + after.width / 2 - before.minX - before.width / 2) * this.planner.zoom;
            this.planner.panY += (after.minY + after.height / 2 - before.minY - before.height / 2) * this.planner.zoom;
        } else if (after.width) {
            this.planner.centerGrid();
        }
        return true;
    }

    add(q, r) {
        if (!this.canEdit() || !this.keepPosition(() => this.grid.addCell(q, r))) return false;
        this.setSelection(this.selected ?? this.grid.getCell(q, r));
        this.onChange({ topology: true });
        return true;
    }

    remove() {
        const cell = this.selected;
        if (!cell || !this.canEdit() || this.grid.shapeEditBlocked(cell)) return;
        const grouped = this.grid.panelExport.groups.some(group => group.cells.some(({ q, r }) => q === cell.q && r === cell.r));
        if (!confirm(i18n.t(grouped ? 'confirm_remove_group_hex' : 'confirm_remove_hex', { code: cell.label }))) return;
        if (!this.canEdit() || !this.keepPosition(() => this.grid.removeCell(cell.q, cell.r))) return;
        this.setSelection(null, { focusCanvas: this.grid.cells.size > 0 });
        if (!this.grid.cells.size) this.firstButton.focus();
        this.onChange({ topology: true });
    }

    loadShape() {
        const shape = this.selected.shape;
        const halfDepth = Math.round(Math.sqrt(3) * this.grid.config.hexSize / 2 * 100) / 100;
        const isHalf = shape?.kind === 'half';
        const isSplit = shape?.kind === 'split';
        const depths = isHalf
            ? Array.from({ length: 6 }, (_, side) => side === shape.side ? halfDepth : 0)
            : (shape?.depths ?? Array(6).fill(0));
        const legacyOption = this.shapeMode.querySelector('option[value="legacy"]');
        if (legacyOption) legacyOption.hidden = shape?.kind !== 'legacy';
        this.shapeMode.value = shape?.kind ?? 'full';
        this.halfSide.value = String(isHalf ? shape.side : 0);
        this.depths.forEach((input, side) => { input.value = String(depths[side]); });
        if (this.splitAxis && this.splitPosMm && this.splitTrimMm) {
            const defaultAxis = this.grid.config.orientation === 'flat-top' ? 1 : 2;
            this.splitAxis.value = String(isSplit ? shape.axis : defaultAxis);
            this.splitPosMm.value = String(roundMetric(isSplit ? shape.positionMm : halfDepth, 2));
            this.syncSplitPercentFromMm();
            this.splitTrimMm.value = String(roundMetric(isSplit ? (shape.trimMm ?? 0) : 0, 2));
        }
    }

    syncSplitPercentFromMm() {
        if (!this.splitPosMm || !this.splitPosPct) return;
        const mm = Number(this.splitPosMm.value);
        const flatWidth = this.getSeamFlatWidth();
        if (!Number.isFinite(mm) || mm <= 0 || !flatWidth) return;
        this.splitPosPct.value = String(roundMetric((mm / flatWidth) * 100, 1));
    }

    syncSplitMmFromPercent() {
        if (!this.splitPosMm || !this.splitPosPct) return;
        const pct = Number(this.splitPosPct.value);
        const flatWidth = this.getSeamFlatWidth();
        if (!Number.isFinite(pct) || pct <= 0 || !flatWidth) return;
        this.splitPosMm.value = String(roundMetric((pct / 100) * flatWidth, 2));
    }

    readDraft() {
        if (this.shapeMode.value === 'cuts') {
            if (this.depths.some(input => !input.validity.valid)) return null;
            const depths = this.depths.map(input => Number(input.value));
            if (depths.some(depth => !Number.isFinite(depth) || depth < 0 || depth >= 1000)) return null;
            return depths.some(Boolean) ? { kind: 'cuts', depths } : { kind: 'full' };
        }
        if (this.shapeMode.value === 'half') {
            return { kind: 'half', side: Number(this.halfSide.value) };
        }
        if (this.shapeMode.value === 'split') {
            if (!this.splitPosMm?.validity.valid || !this.splitTrimMm?.validity.valid) return null;
            const axis = Number(this.splitAxis.value);
            const positionMm = Number(this.splitPosMm.value);
            const trimMm = Number(this.splitTrimMm.value);
            if (!Number.isInteger(axis) || axis < 0 || axis > 2 ||
                !Number.isFinite(positionMm) || positionMm <= 0 || positionMm >= 1000 ||
                !Number.isFinite(trimMm) || trimMm < 0 || trimMm >= 1000) return null;
            return { kind: 'split', axis, positionMm, trimMm };
        }
        return { kind: this.shapeMode.value };
    }

    updateDraft() {
        const shape = this.readDraft();
        this.halfField.classList.toggle('hidden', this.shapeMode.value !== 'half');
        this.cuts.classList.toggle('hidden', this.shapeMode.value !== 'cuts');
        this.splitFields?.classList.toggle('hidden', this.shapeMode.value !== 'split');
        if (this.shapeMode.value === 'split') {
            const parts = shape ? getSplitCellParts({ ...this.selected, shape }, this.grid.config) : [];
            const valid = parts.length === 2;
            this.applyButton.disabled = !this.canEdit() || this.grid.shapeEditBlocked(this.selected) ||
                !valid || JSON.stringify(this.selected.shape) === JSON.stringify(shape);
            if (valid) {
                const dim1 = dimensions(HexMath.getPolygonBounds(parts[0].vertices));
                const dim2 = dimensions(HexMath.getPolygonBounds(parts[1].vertices));
                this.status.textContent = i18n.t('split_dimensions', {
                    w1: dim1.width, h1: dim1.height, w2: dim2.width, h2: dim2.height
                });
            } else {
                this.status.textContent = i18n.t('split_invalid');
            }
            if (this.details.open) this.drawDraft([], parts);
            return;
        }
        const vertices = shape ? HexMath.getCellVertices({ ...this.selected, shape }, this.grid.config) : [];
        const valid = vertices.length >= 3;
        this.applyButton.disabled = !this.canEdit() || this.grid.shapeEditBlocked(this.selected) ||
            !valid || JSON.stringify(this.selected.shape) === JSON.stringify(shape);
        this.status.textContent = valid
            ? i18n.t('shape_dimensions', dimensions(HexMath.getPolygonBounds(vertices)))
            : i18n.t('shape_invalid');
        if (this.details.open) this.drawDraft(vertices);
    }

    applyShape() {
        const shape = this.readDraft();
        if (!this.canEdit() || !this.selected || !shape || this.applyButton.disabled) return;
        const hasSeam = this.grid.cornerSeams.some(seam => getCornerSeamSide(seam, this.selected) !== null);
        if (!this.keepPosition(() => this.grid.setCellShape(this.selected, shape))) return;
        this.loadShape();
        this.updateDraft();
        this.refreshSeamUI(true);
        this.planner.canvas.focus({ preventScroll: true });
        this.onChange({ topology: false, remapImages: hasSeam });
    }

    getSeamFlatWidth() {
        return Math.sqrt(3) * this.grid.config.hexSize;
    }

    refreshSeamUI(preserveSelection = false) {
        if (!this.seamEditor || !this.selected) return;
        const previousValue = preserveSelection ? this.seamNeighbor.value : '';
        const activeNeighbors = this.grid.getActiveNeighbors(this.selected);
        this.seamNeighbor.replaceChildren(...activeNeighbors.map(({ cell, side }) => {
            const seam = this.grid.getCornerSeam(this.selected, cell);
            const label = seam
                ? i18n.t('seam_side_option_active', { code: cell.label, side: side + 1, depth: roundMetric(seam.depthMm, 2) })
                : i18n.t('seam_side_option', { code: cell.label, side: side + 1 });
            return new Option(label, String(side));
        }));
        if (preserveSelection && previousValue !== '' &&
            [...this.seamNeighbor.options].some(option => option.value === previousValue)) {
            this.seamNeighbor.value = previousValue;
        }
        const hasNeighbors = activeNeighbors.length > 0;
        this.seamNeighbor.disabled = !hasNeighbors;
        this.seamDepthMm.disabled = !hasNeighbors;
        this.seamDepthPct.disabled = !hasNeighbors;
        if (!hasNeighbors) {
            this.applySeamButton.disabled = true;
            this.removeSeamButton.classList.add('hidden');
            this.seamDepthMm.value = '0';
            this.seamDepthPct.value = '0';
            this.seamStatus.textContent = i18n.t('seam_no_neighbors');
            return;
        }
        this.loadSeamDepth();
        this.updateSeamDraft();
    }

    getSelectedSeamTarget() {
        if (!this.selected || this.seamNeighbor?.disabled || this.seamNeighbor?.value === '') return null;
        const side = Number(this.seamNeighbor.value);
        const match = this.grid.getActiveNeighbors(this.selected).find(entry => entry.side === side);
        return match ? { side, neighbor: match.cell } : null;
    }

    loadSeamDepth() {
        const target = this.getSelectedSeamTarget();
        if (!target) return;
        const seam = this.grid.getCornerSeam(this.selected, target.neighbor);
        const depthMm = seam ? seam.depthMm : 0;
        this.seamDepthMm.value = String(roundMetric(depthMm, 2));
        this.syncSeamPercentFromMm();
    }

    syncSeamPercentFromMm() {
        const mm = Number(this.seamDepthMm.value);
        const flatWidth = this.getSeamFlatWidth();
        if (!Number.isFinite(mm) || mm < 0 || !flatWidth) return;
        this.seamDepthPct.value = String(roundMetric((mm / flatWidth) * 100, 1));
    }

    syncSeamMmFromPercent() {
        const pct = Number(this.seamDepthPct.value);
        const flatWidth = this.getSeamFlatWidth();
        if (!Number.isFinite(pct) || pct < 0 || !flatWidth) return;
        this.seamDepthMm.value = String(roundMetric((pct / 100) * flatWidth, 2));
    }

    readSeamDraft() {
        const target = this.getSelectedSeamTarget();
        if (!target || !this.seamDepthMm.validity.valid) return null;
        const depthMm = Number(this.seamDepthMm.value);
        if (!Number.isFinite(depthMm) || depthMm < 0 || depthMm >= 1000) return null;
        return { ...target, depthMm };
    }

    updateSeamDraft() {
        const target = this.getSelectedSeamTarget();
        if (!target) return;
        const existingSeam = this.grid.getCornerSeam(this.selected, target.neighbor);
        this.removeSeamButton.classList.toggle('hidden', !existingSeam);
        this.removeSeamButton.disabled = !this.canEdit() || !existingSeam;
        if (this.selected.locked || target.neighbor.locked) {
            this.removeSeamButton.disabled = this.applySeamButton.disabled = true;
            this.seamStatus.textContent = i18n.t('edit_locked');
            return;
        }

        const draft = this.readSeamDraft();
        if (!draft) {
            this.applySeamButton.disabled = true;
            this.seamStatus.textContent = i18n.t('seam_invalid');
            return;
        }
        const { side, neighbor, depthMm } = draft;
        if (depthMm > 0 && (this.selected.shape?.kind === 'split' || neighbor.shape?.kind === 'split')) {
            this.applySeamButton.disabled = true;
            this.seamStatus.textContent = i18n.t('seam_split_incompatible');
            return;
        }
        const hexSize = this.grid.config.hexSize;
        const shapeA = withSideCutDepth(this.selected.shape, side, depthMm, hexSize);
        const shapeB = withSideCutDepth(neighbor.shape, oppositeSide(side), depthMm, hexSize);
        const validA = HexMath.getCellVertices({ ...this.selected, shape: shapeA }, this.grid.config).length >= 3;
        const validB = HexMath.getCellVertices({ ...neighbor, shape: shapeB }, this.grid.config).length >= 3;
        const valid = validA && validB;
        const currentA = getCellSideCutDepth(this.selected, side, hexSize);
        const currentB = getCellSideCutDepth(neighbor, oppositeSide(side), hexSize);
        const unchanged = existingSeam
            ? Math.abs(existingSeam.depthMm - depthMm) < 1e-6 &&
              Math.abs(currentA - depthMm) < 1e-6 &&
              Math.abs(currentB - depthMm) < 1e-6
            : depthMm === 0;
        this.applySeamButton.disabled = !this.canEdit() || !valid || unchanged;
        if (!valid) {
            this.seamStatus.textContent = i18n.t('seam_invalid');
        } else {
            const pct = roundMetric((depthMm / this.getSeamFlatWidth()) * 100, 1);
            this.seamStatus.textContent = i18n.t('seam_preview_status', {
                current: this.selected.label,
                neighbor: neighbor.label,
                depth: roundMetric(depthMm, 2),
                pct
            });
        }
    }

    applySeam() {
        const draft = this.readSeamDraft();
        if (!this.canEdit() || !this.selected || !draft || this.applySeamButton.disabled) return;
        if (!this.keepPosition(() => this.grid.setCornerSeam(this.selected, draft.side, draft.depthMm))) return;
        this.loadShape();
        this.updateDraft();
        this.refreshSeamUI(true);
        this.planner.canvas.focus({ preventScroll: true });
        this.onChange({ topology: false, remapImages: true });
    }

    removeSeam() {
        const target = this.getSelectedSeamTarget();
        if (!this.canEdit() || !this.selected || !target) return;
        if (!this.keepPosition(() => this.grid.removeCornerSeam(this.selected, target.neighbor))) return;
        this.loadShape();
        this.updateDraft();
        this.refreshSeamUI(true);
        this.planner.canvas.focus({ preventScroll: true });
        this.onChange({ topology: false, remapImages: true });
    }

    drawDraft(vertices, splitParts = null) {
        const { width, height } = this.preview;
        const ctx = this.preview.getContext('2d');
        const config = this.grid.config;
        const full = HexMath.getCellVertices({ ...this.selected, shape: { kind: 'full' } }, config);
        const bounds = HexMath.getPolygonBounds(full);
        const scale = Math.min((width - 32) / bounds.width, (height - 32) / bounds.height);
        const points = polygon => polygon.map(({ x, y }) => [
            width / 2 + (x - bounds.minX - bounds.width / 2) * scale,
            height / 2 + (y - bounds.minY - bounds.height / 2) * scale
        ]);
        const trace = polygon => {
            ctx.beginPath();
            for (const [x, y] of polygon) ctx.lineTo(x, y);
            ctx.closePath();
        };
        const outline = points(full);
        ctx.clearRect(0, 0, width, height);
        trace(outline);
        ctx.strokeStyle = '#6b7280';
        ctx.setLineDash([3, 2]);
        ctx.stroke();
        ctx.setLineDash([]);
        if (splitParts?.length) {
            const fills = ['#58a6ff', '#34d399'];
            splitParts.forEach((part, idx) => {
                const poly = points(part.vertices);
                trace(poly);
                ctx.fillStyle = fills[idx % fills.length];
                ctx.fill();
                const cx = poly.reduce((sum, [px]) => sum + px / poly.length, 0);
                const cy = poly.reduce((sum, [, py]) => sum + py / poly.length, 0);
                ctx.fillStyle = '#081422';
                ctx.font = 'bold 11px sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(String(idx + 1), cx, cy);
            });
        } else if (vertices.length) {
            trace(points(vertices));
            ctx.fillStyle = '#58a6ff';
            ctx.fill();
        }
        ctx.fillStyle = '#e5e7eb';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        outline.forEach(([x, y], side) => {
            const next = outline[(side + 1) % 6];
            const midX = (x + next[0]) / 2;
            const midY = (y + next[1]) / 2;
            ctx.fillText(String(side + 1), width / 2 + (midX - width / 2) * 1.27, height / 2 + (midY - height / 2) * 1.27);
        });
    }
}

function roundMetric(value, decimals) {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

function dimensions({ width, height }) {
    const format = new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 2 });
    return { width: format.format(width), height: format.format(height) };
}
