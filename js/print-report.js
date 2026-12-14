import HexMath from './hex-math.js';
import { getTileRaster, getTileRasterError, tileCropMissesSource } from './image-processor.js';
import { bedRotation, framePlan } from './print-geometry.js';
import { getPanelGeometry, getPanelRaster } from './panel-export.js';
import { expandCellParts } from './corner-seams.js';
import { cellKey } from './grid-topology.js';
import { i18n } from './i18n.js';

export const QUALITY_COLORS = { missing: '#a0a9b5', good: '#4ade80', low: '#facc15', poor: '#fb7185' };
const LEVELS = ['good', 'low', 'poor', 'missing'];

export function sourceQuality(cell, config, processor, targetDpi = config.dpi) {
    const image = processor.getImage(cell.imageId);
    const source = image && processor.getRotatedCanvasOrImage(image);
    if (!source) return { level: 'missing' };
    const crop = cell.cropRegion ?? {
        w: source.naturalWidth || source.width, h: source.naturalHeight || source.height
    };
    const nominal = HexMath.getHexDimensions(config.hexSize, config.orientation);
    const x = crop.w * 25.4 / nominal.width, y = crop.h * 25.4 / nominal.height;
    if (!(x > 0 && y > 0)) return { level: 'missing' };
    const native = Math.min(x, y);
    const target = targetDpi === 'original' ? native : Number(targetDpi);
    const level = native + 0.1 >= target ? 'good' : native * 2 + 0.1 >= target ? 'low' : 'poor';
    return { level, x, y, native, target };
}

export function analyzePrint(grid, processor) {
    const plan = framePlan(grid);
    const { config } = grid;
    const issues = [];
    const quality = new Map();
    const active = grid.getActiveCells();
    const panels = [];
    const check = (scope, reference, bounds) => {
        if (!config.bedVerify) return;
        if (bedRotation(bounds, config.bedX, config.bedY) === null) {
            issues.push({ scope, ...reference, reason: 'print_bed_exceeded', bounds });
        }
    };
    for (const cell of active) {
        const key = cellKey(cell.q, cell.r);
        const stats = sourceQuality(cell, config, processor);
        quality.set(key, stats);
        const ref = { key, label: cell.label };
        if (stats.level === 'missing') issues.push({
            scope: 'tile', ...ref, reason: cell.skipArtwork ? 'print_skipped_tile' : cell.imageId ? 'export_missing_image' : 'print_missing_tile'
        });
        else if (stats.level !== 'good') issues.push({ scope: 'tile', ...ref, reason: 'print_quality_target', stats });
        for (const part of expandCellParts(cell, config)) {
            if (stats.level !== 'missing') {
                const raster = getTileRaster(part, config);
                const image = processor.getImage(part.imageId);
                const source = processor.getRotatedCanvasOrImage(image);
                const error = getTileRasterError(raster) ??
                    (tileCropMissesSource(part, config, raster, source)
                        ? 'print_crop_outside_source' : null);
                if (error) issues.push({ scope: 'tile', key, label: part.label, reason: error });
            }
            check('tile', { key, label: part.label }, HexMath.getPolygonBounds(HexMath.getCellVertices(part, config)));
        }
    }
    for (const { cell, part, frame } of plan.parts) {
        if (!frame) continue;
        const ref = { key: cellKey(cell.q, cell.r), label: part.label };
        if (frame.error) issues.push({ scope: 'frame', ...ref, reason: frame.error });
        else check('frame', ref, frame.bounds);
    }
    grid.panelExport.groups.forEach((group, index) => {
        const ref = { group: group.id, number: index + 1 };
        try {
            const geometry = getPanelGeometry(group, grid);
            const bounds = geometry.bbox;
            const rotation = config.bedVerify ? bedRotation(bounds, config.bedX, config.bedY) : undefined;
            panels.push({ ...ref, bounds, rotation });
            check('panel', ref, bounds);
            const missing = geometry.members.filter(cell => quality.get(cellKey(cell.q, cell.r))?.level === 'missing');
            if (missing.length) {
                issues.push({ scope: 'panel', ...ref, reason: 'export_panel_missing_image', cells: missing.map(cell => cell.label) });
            }
            try {
                const raster = getPanelRaster(geometry, grid);
                for (const cell of geometry.members) {
                    if (missing.includes(cell)) continue;
                    const key = cellKey(cell.q, cell.r);
                    const stats = sourceQuality(cell, config, processor, raster.scale * 25.4);
                    if (stats.level === 'good') continue;
                    if (LEVELS.indexOf(stats.level) > LEVELS.indexOf(quality.get(key).level)) quality.set(key, stats);
                    if (config.dpi === 'original') {
                        issues.push({ scope: 'panel', ...ref, reason: 'print_quality_target', stats, cells: [cell.label] });
                    }
                }
            } catch {
                issues.push({ scope: 'panel', ...ref, reason: 'export_too_large' });
            }
        } catch {
            issues.push({ scope: 'panel', ...ref, reason: 'export_panel_invalid' });
        }
    });
    const images = active.filter(cell => cell.imageId).length;
    const tileFiles = plan.parts.filter(({ cell }) => cell.imageId).length;
    return { plan, quality, issues, panels, images, tileFiles, active: active.length };
}

const numberFormats = new Map();
export function mm(value, digits = 1) {
    const key = `${i18n.locale}:${digits}`;
    if (!numberFormats.has(key)) numberFormats.set(key, new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: digits }));
    return numberFormats.get(key).format(value);
}
export const sizeText = bounds => `${mm(bounds.width, 2)} × ${mm(bounds.height, 2)} mm`;

export default class PrintReport {
    constructor({ grid, processor, planner, navigate }) {
        this.grid = grid;
        this.processor = processor;
        this.planner = planner;
        this.navigate = navigate;
        this.root = document.getElementById('print-report');
        this.qualityToggle = document.getElementById('chk-quality-overlay');
        const legend = document.getElementById('quality-legend');
        this.qualityToggle.addEventListener('change', () => {
            legend.hidden = !this.qualityToggle.checked;
            this.refresh();
        });
        this.root.addEventListener('toggle', () => { if (this.root.open) this.refresh(); });
        document.addEventListener('languagechange', () => this.refresh());
    }

    refresh() {
        if (this.scheduled) return;
        this.scheduled = requestAnimationFrame(() => {
            this.scheduled = 0;
            this.render();
        });
    }

    render() {
        const plan = framePlan(this.grid);
        document.getElementById('print-wall-size').textContent = i18n.t('print_dimensions', {
            tiles: sizeText(plan.tiles), wall: sizeText(plan.wall)
        });
        if (!this.root.open && !this.qualityToggle.checked) {
            this.planner.qualityMap = null;
            this.planner.scheduleRender();
            return;
        }
        const report = analyzePrint(this.grid, this.processor);
        this.planner.qualityMap = this.qualityToggle.checked ? report.quality : null;
        this.planner.scheduleRender();
        this.renderQuality(report);
        if (!this.root.open) return;
        document.getElementById('print-report-summary').textContent = i18n.t('print_counts', {
            positions: report.active, parts: plan.parts.length, images: report.images, tiles: report.tileFiles,
            panels: report.panels.length, frames: this.grid.config.frameEnable ? plan.parts.length : 0, models: plan.groups.length
        });
        const panelList = document.getElementById('print-panel-fit');
        panelList.replaceChildren(...report.panels.map(panel => this.link(panel,
            `${i18n.t('panel_group_name', { number: panel.number })} · ${sizeText(panel.bounds)} · ${this.rotationText(panel.rotation)}`)));
        const issues = document.getElementById('print-issues');
        issues.replaceChildren(...report.issues.map(issue => {
            const label = issue.group ? i18n.t('panel_group_name', { number: issue.number }) : issue.label;
            const name = i18n.t(`print_scope_${issue.scope}`);
            const detail = i18n.t(issue.reason, issue.stats ? { source: mm(issue.stats.native), target: mm(issue.stats.target) } : {});
            const extra = issue.bounds ? ` · ${sizeText(issue.bounds)}` : issue.cells ? ` · ${issue.cells.join(', ')}` : '';
            return this.link(issue, `${name} ${label} · ${detail}${extra}`);
        }));
        document.getElementById('print-all-clear').hidden = report.issues.length > 0;
    }

    renderQuality(report) {
        const output = document.getElementById('quality-selection');
        const cell = this.planner.getSelectedCell();
        const quality = cell ? report.quality.get(cellKey(cell.q, cell.r)) : null;
        output.textContent = !quality ? '' : quality.level === 'missing'
            ? `${cell.label} · ${i18n.t('quality_missing')}`
            : `${cell.label} · ${mm(quality.x)} × ${mm(quality.y)} PPI · ${i18n.t(`quality_${quality.level}`)}`;
    }

    rotationText(rotation) {
        if (rotation === null) return i18n.t('print_bed_exceeded');
        if (rotation === undefined) return i18n.t('print_bed_off');
        return i18n.t('print_bed_angle', { angle: rotation });
    }

    link(reference, text) {
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-secondary btn-sm print-jump';
        button.textContent = text;
        button.addEventListener('click', () => this.navigate(reference));
        li.append(button);
        return li;
    }
}
