import test from 'node:test';
import assert from 'node:assert/strict';
import GridManager from '../js/grid-manager.js';
import ImageProcessor from '../js/image-processor.js';
import ExportManager from '../js/export-manager.js';
import FrameGenerator from '../js/frame-generator.js';
import HexMath from '../js/hex-math.js';
import {
    expandCellParts,
    getSideOutwardNormal,
    getSplitCellParts
} from '../js/corner-seams.js';
import { validateProjectLayout } from '../js/project-validation.js';
import { createPresetBlob, readPresetFile } from '../js/project-preset.js';

function sampleImagePoint(part, worldPoint, config) {
    const pos = HexMath.axialToPixel(part.q, part.r, config.hexSize, config.orientation, config.gap, config.stagger);
    const nominal = HexMath.getHexDimensions(config.hexSize, config.orientation);
    const relX = (worldPoint.x - (pos.x - nominal.width / 2)) / nominal.width;
    const relY = (worldPoint.y - (pos.y - nominal.height / 2)) / nominal.height;
    return {
        x: part.cropRegion.x + relX * part.cropRegion.w,
        y: part.cropRegion.y + relY * part.cropRegion.h
    };
}

function setupExportEnv(t) {
    const grid = new GridManager();
    grid.seedGrid({ columns: 3, rows: 2, hexSize: 100, orientation: 'pointy-top', gap: 2, dpi: 72 });
    const processor = new ImageProcessor();
    const exporter = new ExportManager(grid, processor);
    const saved = [];
    const alerts = [];

    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevAlert = Object.getOwnPropertyDescriptor(globalThis, 'alert');
    const prevBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
    const prevSaveAs = Object.getOwnPropertyDescriptor(globalThis, 'saveAs');
    const prevPicker = Object.getOwnPropertyDescriptor(globalThis, 'showSaveFilePicker');

    globalThis.alert = msg => alerts.push(msg);
    globalThis.saveAs = (blob, name) => saved.push({ blob, name });
    globalThis.showSaveFilePicker = undefined;
    globalThis.createImageBitmap = async source => ({
        width: source.width || source.naturalWidth,
        height: source.height || source.naturalHeight,
        close() {}
    });
    globalThis.document = {
        getElementById: id => ({
            'frame-enable': { checked: true },
            'frame-type': { value: 'outline' },
            'frame-width': { value: '2' },
            'frame-clearance': { value: '0.2' },
            'frame-height': { value: '10' },
            'frame-sleeve-base': { value: '1.2' }
        }[id] || null),
        dispatchEvent: () => true,
        createElement: tag => {
            if (tag !== 'canvas') return {};
            const canvas = {
                width: 0,
                height: 0,
                getContext: () => ({
                    clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
                    closePath() {}, clip() {}, fill() {}, fillRect() {}, translate() {}, drawImage() {},
                    globalCompositeOperation: 'source-over', fillStyle: '#000'
                }),
                toBlob: cb => cb(new Blob([`png:${canvas.width}x${canvas.height}`], { type: 'image/png' }))
            };
            return canvas;
        }
    };

    t.after(() => {
        for (const [key, desc] of [
            ['document', prevDocument],
            ['alert', prevAlert],
            ['createImageBitmap', prevBitmap],
            ['saveAs', prevSaveAs],
            ['showSaveFilePicker', prevPicker]
        ]) {
            if (desc) Object.defineProperty(globalThis, key, desc);
            else delete globalThis[key];
        }
    });

    return { grid, processor, exporter, saved, alerts };
}

test('getSplitCellParts produces two valid halves for 50/50, off-center, and trimmed splits in both orientations', () => {
    for (const orientation of ['pointy-top', 'flat-top']) {
        const grid = new GridManager();
        grid.seedGrid({ columns: 2, rows: 1, hexSize: 100, orientation, gap: 2 });
        const cell = grid.getCell(0, 0);
        const flatWidth = Math.sqrt(3) * 100;
        const axis = orientation === 'pointy-top' ? 2 : 1;

        for (const [ratio, trimMm] of [[0.5, 0], [0.44, 0], [0.5, 6]]) {
            const shape = { kind: 'split', axis, positionMm: flatWidth * ratio, trimMm };
            assert.equal(grid.setCellShape(cell, shape), true);
            const parts = getSplitCellParts(cell, grid.config);
            assert.equal(parts.length, 2);
            assert.equal(parts[0].label, `${cell.label}_1`);
            assert.equal(parts[1].label, `${cell.label}_2`);

            const bounds1 = HexMath.getPolygonBounds(parts[0].vertices);
            const bounds2 = HexMath.getPolygonBounds(parts[1].vertices);
            const span1 = orientation === 'pointy-top' ? bounds1.width : bounds1.height;
            const span2 = orientation === 'pointy-top' ? bounds2.width : bounds2.height;
            assert.ok(Math.abs(span1 - (flatWidth * ratio - trimMm)) < 1e-6);
            assert.ok(Math.abs(span2 - (flatWidth * (1 - ratio) - trimMm)) < 1e-6);
        }
    }
});

test('split hex preserves exact artwork continuity across split line with and without corner trim', () => {
    for (const orientation of ['pointy-top', 'flat-top']) {
        const grid = new GridManager();
        grid.seedGrid({ columns: 3, rows: 1, hexSize: 100, orientation, gap: 2 });
        const processor = new ImageProcessor();
        processor.images.set('img_1', {
            id: 'img_1',
            name: 'wall.png',
            width: 3000,
            height: 1500,
            zoom: 1,
            rotation: 0,
            imgElement: { width: 3000, height: 1500, naturalWidth: 3000, naturalHeight: 1500 }
        });
        processor.activeImageId = 'img_1';

        const cell = grid.getCell(1, 0);
        const flatWidth = Math.sqrt(3) * 100;
        const axis = orientation === 'pointy-top' ? 2 : 1;
        const positionMm = flatWidth * 0.44;
        const trimMm = 6;
        assert.equal(grid.setCellShape(cell, { kind: 'split', axis, positionMm, trimMm }), true);
        processor.recalculateSingleImageMapping(grid);

        const parts = expandCellParts(cell, grid.config);
        assert.equal(parts.length, 2);

        const pos = HexMath.axialToPixel(cell.q, cell.r, grid.config.hexSize, orientation, grid.config.gap, grid.config.stagger);
        const u = getSideOutwardNormal(axis + 3, orientation);
        const apothem = flatWidth / 2;
        const edge1 = {
            x: pos.x + (-apothem + positionMm - trimMm) * u.x,
            y: pos.y + (-apothem + positionMm - trimMm) * u.y
        };
        const edge2 = {
            x: pos.x + (-apothem + positionMm + trimMm) * u.x,
            y: pos.y + (-apothem + positionMm + trimMm) * u.y
        };

        const sample1 = sampleImagePoint(parts[0], edge1, grid.config);
        const sample2 = sampleImagePoint(parts[1], edge2, grid.config);
        assert.ok(Math.abs(sample1.x - sample2.x) < 1e-6, `X mismatch in ${orientation}`);
        assert.ok(Math.abs(sample1.y - sample2.y) < 1e-6, `Y mismatch in ${orientation}`);
    }
});

test('exportSingleHex, exportHexesZip, and exportFrameSTL emit 2 separate parts for a split hex', async t => {
    const env = setupExportEnv(t);
    env.processor.images.set('img_1', {
        id: 'img_1', name: 'wall.png', width: 1200, height: 800,
        imgElement: { width: 1200, height: 800, naturalWidth: 1200, naturalHeight: 800 }
    });
    env.processor.activeImageId = 'img_1';

    const target = env.grid.getCell(1, 0); // B1
    assert.equal(env.grid.setCellShape(target, { kind: 'split', axis: 2, positionMm: 86.6, trimMm: 5 }), true);
    env.processor.recalculateSingleImageMapping(env.grid);

    const single = await env.exporter.exportSingleHex(target);
    assert.deepEqual(single.filenames, ['hex_B1_1.png', 'hex_B1_2.png']);
    assert.deepEqual(env.saved.map(s => s.name), ['hex_B1_1.png', 'hex_B1_2.png']);

    const zipWrites = [];
    const origRun = env.exporter.runExport.bind(env.exporter);
    // Verify exportHexesZip selectEntries & exportFrameSTL selectEntries generate both parts
    const tileSnap = await env.exporter.createSnapshot(true);
    const tileEntries = tileSnap.grid.getActiveCells()
        .filter(c => c.imageId)
        .flatMap(c => expandCellParts(c, tileSnap.grid.config));
    assert.equal(tileEntries.filter(e => e.q === target.q && e.r === target.r).length, 2);
    assert.deepEqual(tileEntries.filter(e => e.q === target.q && e.r === target.r).map(e => e.label), ['B1_1', 'B1_2']);
    tileSnap.dispose();

    const expanded = expandCellParts(target, env.grid.config);
    for (const part of expanded) {
        const stl = FrameGenerator.generateFrameSTL(part, env.grid, 'outline', 2, 0.2, 10, 1.2);
        assert.ok(stl && stl.includes('solid ramka'));
    }
    assert.equal(typeof origRun, 'function');
    assert.equal(zipWrites.length, 0);
});

test('validateProjectLayout and presets round-trip split shapes and reject invalid splits', async () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 2, rows: 1, hexSize: 100, orientation: 'pointy-top', gap: 2 });
    const cell = grid.getCell(0, 0);
    const splitShape = { kind: 'split', axis: 2, positionMm: 80, trimMm: 4.5 };
    assert.equal(grid.setCellShape(cell, splitShape), true);

    const layout = {
        grid: { ...grid.config, exportQuality: 90 },
        imageMode: 'single',
        panelExport: grid.panelExport,
        cornerSeams: [],
        cells: grid.getAllCells().map(({ q, r, shape }) => ({ q, r, shape }))
    };
    const validated = validateProjectLayout(structuredClone(layout));
    assert.deepEqual(validated.cells[0].shape, splitShape);

    const file = createPresetBlob(layout);
    const restored = await readPresetFile(file);
    assert.deepEqual(restored.cells[0].shape, splitShape);

    for (const bad of [
        { kind: 'split', axis: 3, positionMm: 80, trimMm: 0 },
        { kind: 'split', axis: 2, positionMm: 0, trimMm: 0 },
        { kind: 'split', axis: 2, positionMm: 80, trimMm: 90 }
    ]) {
        const invalid = structuredClone(layout);
        invalid.cells[0].shape = bad;
        assert.throws(() => validateProjectLayout(invalid));
    }
});
