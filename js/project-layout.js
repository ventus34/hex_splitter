import HexMath from './hex-math.js';
import { i18n } from './i18n.js';
import { PROJECT_SCHEMA_VERSION, parseBoundedNumber } from './project-validation.js';

const fieldIds = {
    grid: {
        columns: 'grid-cols', rows: 'grid-rows', hexSize: 'hex-size', orientation: 'hex-orientation',
        stagger: 'hex-stagger', gap: 'hex-gap', dpi: 'export-dpi', exportFormat: 'export-format',
        exportQuality: 'export-quality'
    },
    bed: { verify: 'bed-verify', sizeX: 'bed-size-x', sizeY: 'bed-size-y' },
    frame: {
        enable: 'frame-enable', type: 'frame-type', width: 'frame-width', clearance: 'frame-clearance',
        height: 'frame-height', sleeveBase: 'frame-sleeve-base', color: 'frame-color', syncWidth: 'chk-sync-frame-width',
        magnetDiameter: 'frame-magnet-diameter', magnetDepth: 'frame-magnet-depth', mountDiameter: 'frame-mount-diameter',
        wireDiameter: 'frame-wire-diameter', engrave: 'frame-engrave'
    },
    previewOptions: {
        showGaps: 'chk-preview-gaps', showLabels: 'chk-preview-labels', showFrames: 'chk-preview-frames',
        showRuler: 'chk-preview-ruler', background: 'preview-bg-select'
    }
};

export const GEOMETRY_FIELDS = ['hexSize', 'orientation', 'stagger', 'gap'];

function readNumber(input) {
    const min = input.min === '' ? -Infinity : Number(input.min);
    const max = input.max === '' ? Infinity : Number(input.max);
    const defaultValue = Number(input.defaultValue);
    const fallback = Number.isFinite(defaultValue) ? defaultValue : (Number.isFinite(min) ? min : 0);
    const value = parseBoundedNumber(input.value, fallback, min, max);
    return input.step === '1' ? Math.round(value) : value;
}

function writeField(input, value) {
    if (input.id === 'export-dpi') {
        input.querySelector('[data-custom-dpi]')?.remove();
        if (value !== undefined && ![...input.options].some(option => option.value === String(value))) {
            const option = new Option(`${value} DPI`, String(value));
            option.dataset.customDpi = '';
            input.add(option);
        }
    }
    if (input.type === 'checkbox') input.checked = value ?? input.defaultChecked;
    else if (value !== undefined) input.value = String(value);
    else if (input.options) input.value = ([...input.options].find(option => option.defaultSelected) ?? input.options[0]).value;
    else input.value = input.defaultValue;
}

export function applyLayoutFields(layout, root = document) {
    for (const [section, ids] of Object.entries(fieldIds)) {
        for (const [field, id] of Object.entries(ids)) {
            const input = root.getElementById(id);
            if (input) writeField(input, layout[section]?.[field]);
        }
    }
    const mode = layout.imageMode ?? 'single';
    for (const radio of root.querySelectorAll('input[name="image-mode"]')) radio.checked = radio.value === mode;
}

export function captureCellLayout(cell, keepImage = true) {
    return {
        q: cell.q,
        r: cell.r,
        shape: structuredClone(cell.shape),
        ...(cell.locked ? { locked: true } : {}),
        ...(cell.skipArtwork ? { skipArtwork: true } : {}),
        imageId: keepImage ? cell.imageId ?? null : null,
        cropRegion: keepImage ? structuredClone(cell.cropRegion ?? null) : null,
        groupId: keepImage ? cell.groupId ?? null : null,
        groupShiftX: keepImage ? cell.groupShiftX ?? null : null,
        groupShiftY: keepImage ? cell.groupShiftY ?? null : null,
        groupZoom: keepImage ? cell.groupZoom ?? null : null
    };
}

export default class LayoutControls {
    constructor(root = document) {
        this.root = root;
        this.inputs = {};
        for (const [section, ids] of Object.entries(fieldIds)) {
            this.inputs[section] = Object.fromEntries(
                Object.entries(ids).map(([field, id]) => [field, root.getElementById(id)])
            );
        }
        this.geometryWarning = root.getElementById('grid-geometry-warning');
        for (const input of root.querySelectorAll('input[type="number"]:not(#planner-photo-tools input)')) {
            input.addEventListener('change', () => {
                input.value = String(readNumber(input));
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
        }
    }

    bind({ onGridConfig, onPrintConfig, onPreview, getHexSize }) {
        const { grid, bed, frame, previewOptions } = this.inputs;
        for (const input of [...GEOMETRY_FIELDS.map(field => grid[field]), grid.dpi, grid.exportQuality]) {
            input.addEventListener('input', onGridConfig);
        }
        grid.exportFormat.addEventListener('change', onGridConfig);
        grid.hexSize.addEventListener('change', () => { grid.hexSize.value = String(getHexSize()); });
        frame.syncWidth.addEventListener('change', onGridConfig);
        for (const input of [bed.sizeX, bed.sizeY, frame.type, frame.width, frame.clearance, frame.height, frame.sleeveBase,
            frame.color, frame.magnetDiameter, frame.magnetDepth, frame.mountDiameter, frame.wireDiameter]) {
            input.addEventListener('input', onPrintConfig);
        }
        frame.engrave.addEventListener('change', onPrintConfig);
        bed.verify.addEventListener('change', onPrintConfig);
        frame.enable.addEventListener('change', onPrintConfig);
        for (const input of Object.values(previewOptions)) input.addEventListener('change', onPreview);
    }

    readStarterSize() {
        const { columns, rows } = this.inputs.grid;
        return { columns: readNumber(columns), rows: readNumber(rows) };
    }

    readConfig(current) {
        const { grid, bed, frame } = this.inputs;
        return {
            columns: current.columns,
            rows: current.rows,
            hexSize: readNumber(grid.hexSize),
            orientation: grid.orientation.value || 'flat-top',
            stagger: grid.stagger.value || 'left',
            gap: readNumber(grid.gap),
            dpi: grid.dpi.value === 'original' ? 'original' : Math.round(parseBoundedNumber(grid.dpi.value, 300, 72, 1200)),
            exportFormat: grid.exportFormat.value || 'png',
            exportQuality: readNumber(grid.exportQuality) / 100,
            bedX: readNumber(bed.sizeX),
            bedY: readNumber(bed.sizeY),
            bedVerify: bed.verify.checked,
            frameEnable: frame.enable.checked,
            frameType: frame.type.value,
            frameWidth: readNumber(frame.width),
            frameClearance: readNumber(frame.clearance),
            frameHeight: readNumber(frame.height),
            frameSleeveBase: readNumber(frame.sleeveBase),
            frameFeatures: {
                magnetDiameter: readNumber(frame.magnetDiameter), magnetDepth: readNumber(frame.magnetDepth),
                mountDiameter: readNumber(frame.mountDiameter), wireDiameter: readNumber(frame.wireDiameter),
                engrave: frame.engrave.checked
            },
            singleImageOffsetX: parseBoundedNumber(current.singleImageOffsetX, 0, -100_000, 100_000),
            singleImageOffsetY: parseBoundedNumber(current.singleImageOffsetY, 0, -100_000, 100_000),
            singleImageScale: parseBoundedNumber(current.singleImageScale, 1, 0.2, 5)
        };
    }

    readPreviewOptions() {
        const { showGaps, showLabels, showFrames, showRuler, background } = this.inputs.previewOptions;
        return {
            showGaps: showGaps.checked, showLabels: showLabels.checked, showFrames: showFrames.checked,
            showRuler: showRuler.checked, background: background.value
        };
    }

    capture(gridManager, { imageMode, activeImageId }) {
        const config = this.readConfig(gridManager.config);
        const { hexSize, orientation, stagger, gap } = gridManager.config;
        const { frame } = this.inputs;
        return {
            layoutVersion: PROJECT_SCHEMA_VERSION,
            grid: {
                columns: config.columns, rows: config.rows, hexSize, orientation, stagger, gap,
                dpi: config.dpi, exportFormat: config.exportFormat, exportQuality: Math.round(config.exportQuality * 100),
                singleImageOffsetX: config.singleImageOffsetX, singleImageOffsetY: config.singleImageOffsetY,
                singleImageScale: config.singleImageScale, topology: 'explicit'
            },
            bed: { verify: config.bedVerify, sizeX: config.bedX, sizeY: config.bedY },
            frame: {
                enable: config.frameEnable, type: frame.type.value, width: config.frameWidth,
                clearance: config.frameClearance, height: config.frameHeight, sleeveBase: config.frameSleeveBase,
                color: frame.color.value, syncWidth: frame.syncWidth.checked, ...config.frameFeatures
            },
            previewOptions: this.readPreviewOptions(),
            imageMode,
            activeImageId,
            panelExport: structuredClone(gridManager.panelExport),
            cornerSeams: structuredClone(gridManager.cornerSeams),
            cells: gridManager.getAllCells().map(cell => captureCellLayout(cell))
        };
    }

    rejectGeometry(config, target) {
        for (const field of GEOMETRY_FIELDS) {
            const input = this.inputs.grid[field];
            // Let the user finish typing the size. Its change event restores the accepted value.
            if (field !== 'hexSize' || input !== target) input.value = String(config[field]);
        }
        this.syncFrameWidth();
        this.geometryWarning.hidden = false;
    }

    syncFrameWidth() {
        const { frame, grid } = this.inputs;
        if (frame.syncWidth.checked) frame.width.value = String(Math.max(1, readNumber(grid.gap)));
        frame.width.disabled = frame.syncWidth.checked;
    }

    syncOptionLabels() {
        const { bed, frame, grid } = this.inputs;
        this.root.querySelector('.id-bed-settings-container').classList.toggle('hidden', !bed.verify.checked);
        this.root.querySelector('.frame-settings-sub').classList.toggle('hidden', !frame.enable.checked);
        this.root.getElementById('frame-sleeve-base-container').classList.toggle('hidden', !frame.enable.checked || frame.type.value !== 'sleeve');
        this.root.getElementById('frame-solid-options').hidden = frame.type.value === 'outline';
        this.root.getElementById('frame-solid-note').hidden = frame.type.value !== 'outline';
        this.root.getElementById('frame-color-hex').textContent = frame.color.value.toUpperCase();
        this.root.getElementById('jpg-quality-group').classList.toggle('hidden', grid.exportFormat.value !== 'jpg');
        this.root.getElementById('val-export-quality').textContent = `${grid.exportQuality.value}%`;
    }

    syncStaggerLabels() {
        const orientation = this.inputs.grid.orientation.value === 'pointy-top' ? 'pointy' : 'flat';
        for (const side of ['left', 'right']) {
            const option = this.root.getElementById(`opt-stagger-${side}`);
            option.dataset.i18n = `stagger_${side}_${orientation}`;
            option.textContent = i18n.t(option.dataset.i18n);
        }
    }

    syncDimensionLabels({ hexSize, orientation }) {
        const { width, height } = HexMath.getHexDimensions(hexSize, orientation);
        const format = new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 1 });
        this.root.getElementById('val-hex-flat-width').textContent = format.format(width);
        this.root.getElementById('val-hex-total-height').textContent = format.format(height);
    }

    syncBedWarning(grid) {
        const exceedsBed = this.inputs.bed.verify.checked && grid.getActiveCells().some(cell => cell.exceedsBedSize);
        this.root.getElementById('bed-warning-message').classList.toggle('hidden', !exceedsBed);
    }
}
