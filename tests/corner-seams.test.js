import test from 'node:test';
import assert from 'node:assert/strict';
import GridManager from '../js/grid-manager.js';
import ImageProcessor from '../js/image-processor.js';
import HexMath from '../js/hex-math.js';
import {
    getCellSideCutDepth,
    getSideOutwardNormal,
    oppositeSide
} from '../js/corner-seams.js';
import { validateProjectLayout } from '../js/project-validation.js';
import { createPresetBlob, readPresetFile } from '../js/project-preset.js';

function makeImageProcessor(width = 4000, height = 2000) {
    const processor = new ImageProcessor();
    const imgId = 'img_test';
    processor.images.set(imgId, {
        id: imgId,
        name: 'test.png',
        width,
        height,
        zoom: 1,
        rotation: 0,
        imgElement: { naturalWidth: width, naturalHeight: height, width, height }
    });
    processor.activeImageId = imgId;
    return { processor, imgId };
}

function sampleImagePoint(cell, worldPoint, config) {
    const pos = HexMath.axialToPixel(cell.q, cell.r, config.hexSize, config.orientation, config.gap, config.stagger);
    const nominal = HexMath.getHexDimensions(config.hexSize, config.orientation);
    const relX = (worldPoint.x - (pos.x - nominal.width / 2)) / nominal.width;
    const relY = (worldPoint.y - (pos.y - nominal.height / 2)) / nominal.height;
    return {
        x: cell.cropRegion.x + relX * cell.cropRegion.w,
        y: cell.cropRegion.y + relY * cell.cropRegion.h
    };
}

test('getSideOutwardNormal aligns with axialToPixel neighbor direction for all 6 sides', () => {
    for (const orientation of ['flat-top', 'pointy-top']) {
        for (const stagger of ['left', 'right']) {
            for (const q of [0, 1]) {
                const posA = HexMath.axialToPixel(q, 0, 100, orientation, 2, stagger);
                for (let side = 0; side < 6; side++) {
                    const offset = HexMath.getNeighborOffset(side, orientation, stagger, q, 0);
                    const posB = HexMath.axialToPixel(q + offset.q, offset.r, 100, orientation, 2, stagger);
                    const dx = posB.x - posA.x;
                    const dy = posB.y - posA.y;
                    const len = Math.hypot(dx, dy);
                    const u = getSideOutwardNormal(side, orientation);
                    assert.ok(Math.abs(u.x - dx / len) < 1e-9, `u.x mismatch for ${orientation}/${stagger}/side=${side}`);
                    assert.ok(Math.abs(u.y - dy / len) < 1e-9, `u.y mismatch for ${orientation}/${stagger}/side=${side}`);
                }
            }
        }
    }
});

test('setCornerSeam trims both touching sides, preserves other cuts, and rejects degenerate cuts atomically', () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 4, rows: 1, hexSize: 100, orientation: 'pointy-top', gap: 2 });

    const c1 = grid.getCell(2, 0); // C-1
    const d1 = grid.getCell(3, 0); // D-1
    assert.ok(c1 && d1);
    assert.equal(c1.label, 'C1');
    assert.equal(d1.label, 'D1');

    // Give D1 an existing cut on side 0 before adding the corner seam on side 2 (left edge of D1)
    assert.equal(grid.setCellShape(d1, { kind: 'cuts', depths: [8, 0, 0, 0, 0, 0] }), true);

    const depthMm = Math.sqrt(3) * 100 * 0.06; // 6% of flat width (~10.3923 mm)
    assert.equal(grid.setCornerSeam(c1, 5, depthMm), true);
    assert.ok(Math.abs(getCellSideCutDepth(c1, 5, 100) - depthMm) < 1e-9);
    assert.ok(Math.abs(getCellSideCutDepth(d1, oppositeSide(5), 100) - depthMm) < 1e-9);
    assert.equal(getCellSideCutDepth(d1, 0, 100), 8);
    assert.equal(grid.cornerSeams.length, 1);

    // Attempting a cut deeper than the hex width should fail atomically without mutating state
    const prevC1 = structuredClone(c1.shape);
    const prevD1 = structuredClone(d1.shape);
    assert.equal(grid.setCornerSeam(c1, 5, 500), false);
    assert.deepEqual(c1.shape, prevC1);
    assert.deepEqual(d1.shape, prevD1);
    assert.equal(grid.cornerSeams.length, 1);
});

test('removeCornerSeam resets both touching sides and removes the seam', () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 3, rows: 1, hexSize: 100, orientation: 'pointy-top', gap: 2 });
    const a = grid.getCell(1, 0);
    const b = grid.getCell(2, 0);
    assert.equal(grid.setCellShape(a, { kind: 'cuts', depths: [5, 0, 0, 0, 0, 0] }), true);
    assert.equal(grid.setCornerSeam(a, 5, 10), true);

    assert.equal(grid.removeCornerSeam(a, b), true);
    assert.equal(grid.cornerSeams.length, 0);
    assert.equal(getCellSideCutDepth(a, 5, 100), 0);
    assert.equal(getCellSideCutDepth(a, 0, 100), 5);
    assert.deepEqual(b.shape, { kind: 'full' });
    assert.equal(grid.removeCornerSeam(a, b), false);
});

test('artwork continuity across corner seam is exact in span and single modes for pointy-top and flat-top', () => {
    const configs = [
        { orientation: 'pointy-top', gap: 0, columns: 4, rows: 1, pair: [[2, 0], [3, 0]], side: 5 },
        { orientation: 'pointy-top', gap: 2, columns: 4, rows: 1, pair: [[2, 0], [3, 0]], side: 5 },
        { orientation: 'flat-top', gap: 2, columns: 3, rows: 1, pair: [[1, 0], [2, -1]], side: 5 },
        { orientation: 'pointy-top', gap: 2, columns: 4, rows: 3, pair: [[2, 0], [3, 0]], side: 5 }
    ];

    for (const cfg of configs) {
        for (const mode of ['span', 'single']) {
            const grid = new GridManager();
            grid.seedGrid({ columns: cfg.columns, rows: cfg.rows, hexSize: 100, orientation: cfg.orientation, gap: cfg.gap });
            const { processor, imgId } = makeImageProcessor();

            const cellA = grid.getCell(cfg.pair[0][0], cfg.pair[0][1]);
            const cellB = grid.getCell(cfg.pair[1][0], cfg.pair[1][1]);
            const depthMm = 10.39;
            assert.equal(grid.setCornerSeam(cellA, cfg.side, depthMm), true);

            if (mode === 'single') {
                processor.recalculateSingleImageMapping(grid);
            } else {
                const spanCells = cfg.columns === 4
                    ? [grid.getCell(1, 0), cellA, cellB]
                    : [grid.getCell(0, 0), cellA, cellB];
                processor.recalculateGroupImageMapping(grid, spanCells, imgId, 1.0, 0, 0);
            }

            const apothem = Math.sqrt(3) * grid.config.hexSize / 2;
            const u = getSideOutwardNormal(cfg.side, cfg.orientation);
            const posA = HexMath.axialToPixel(cellA.q, cellA.r, grid.config.hexSize, cfg.orientation, cfg.gap, grid.config.stagger);
            const posB = HexMath.axialToPixel(cellB.q, cellB.r, grid.config.hexSize, cfg.orientation, cfg.gap, grid.config.stagger);
            const edgeA = { x: posA.x + (apothem - depthMm) * u.x, y: posA.y + (apothem - depthMm) * u.y };
            const edgeB = { x: posB.x - (apothem - depthMm) * u.x, y: posB.y - (apothem - depthMm) * u.y };

            const sampleA = sampleImagePoint(cellA, edgeA, grid.config);
            const sampleB = sampleImagePoint(cellB, edgeB, grid.config);
            const nominal = HexMath.getHexDimensions(grid.config.hexSize, cfg.orientation);
            const scale = cellA.cropRegion.w / nominal.width;

            assert.ok(
                Math.abs((sampleB.x - sampleA.x) - cfg.gap * scale * u.x) < 1e-6,
                `X continuity mismatch for ${cfg.orientation} gap=${cfg.gap} mode=${mode}`
            );
            assert.ok(
                Math.abs((sampleB.y - sampleA.y) - cfg.gap * scale * u.y) < 1e-6,
                `Y continuity mismatch for ${cfg.orientation} gap=${cfg.gap} mode=${mode}`
            );
        }
    }
});

test('validateProjectLayout validates cornerSeams and rejects invalid/non-adjacent/duplicate seams', () => {
    const baseLayout = () => {
        const grid = new GridManager();
        grid.seedGrid({ columns: 3, rows: 1, hexSize: 100, orientation: 'pointy-top', gap: 2 });
        return {
            grid: { ...grid.config, exportQuality: 90 },
            cells: grid.getAllCells().map(({ q, r, shape }) => ({ q, r, shape }))
        };
    };

    const legacy = baseLayout();
    assert.deepEqual(validateProjectLayout(legacy).cornerSeams, []);

    const valid = baseLayout();
    valid.cornerSeams = [{ a: { q: 2, r: 0 }, b: { q: 1, r: 0 }, side: 2, depthMm: 10.5 }];
    const validated = validateProjectLayout(valid);
    assert.deepEqual(validated.cornerSeams, [{ a: { q: 1, r: 0 }, b: { q: 2, r: 0 }, side: 5, depthMm: 10.5 }]);
    const withCuts = baseLayout();
    withCuts.cornerSeams = [
        { a: { q: 2, r: 0 }, b: { q: 1, r: 0 }, side: 2, depthMm: 10.5, baseDepths: [3, 5] }
    ];
    assert.deepEqual(validateProjectLayout(withCuts).cornerSeams[0].baseDepths, [5, 3]);

    for (const badSeams of [
        [{ a: { q: 0, r: 0 }, b: { q: 2, r: 0 }, side: 5, depthMm: 10 }],
        [{ a: { q: 0, r: 0 }, b: { q: 1, r: 0 }, side: 2, depthMm: 10 }],
        [{ a: { q: 0, r: 0 }, b: { q: 1, r: 0 }, side: 5, depthMm: 0 }],
        [{ a: { q: 0, r: 0 }, b: { q: 1, r: 0 }, side: 5, depthMm: 10, baseDepths: [-1, 0] }],
        [{ a: { q: 0, r: 0 }, b: { q: 1, r: 0 }, side: 5, depthMm: 10 }, { a: { q: 1, r: 0 }, b: { q: 0, r: 0 }, side: 2, depthMm: 10 }]
    ]) {
        const invalid = baseLayout();
        invalid.cornerSeams = badSeams;
        assert.throws(() => validateProjectLayout(invalid), error => error.code?.startsWith('SEAM_'));
    }
});

test('presets round-trip cornerSeams', async () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 3, rows: 1, hexSize: 100, orientation: 'pointy-top', gap: 2 });
    const c1 = grid.getCell(1, 0);
    const d1 = grid.getCell(2, 0);
    assert.ok(grid.setCellShape(d1, { kind: 'cuts', depths: [0, 0, 5, 0, 0, 0] }));
    assert.equal(grid.setCornerSeam(c1, 5, 11.25), true);

    const layout = {
        grid: { ...grid.config, exportQuality: 90 },
        imageMode: 'single',
        panelExport: grid.panelExport,
        cornerSeams: structuredClone(grid.cornerSeams),
        cells: grid.getAllCells().map(({ q, r, shape }) => ({ q, r, shape }))
    };
    const file = createPresetBlob(layout);
    const restored = await readPresetFile(file);
    assert.deepEqual(restored.cornerSeams, grid.cornerSeams);
    const reloaded = new GridManager();
    reloaded.seedGrid(restored.grid);
    reloaded.restoreCells(restored.cells);
    reloaded.cornerSeams = restored.cornerSeams;
    const newB = reloaded.getCell(d1.q, d1.r);
    assert.ok(reloaded.removeCornerSeam(reloaded.getCell(c1.q, c1.r), newB));
    assert.equal(getCellSideCutDepth(newB, 2, 100), 5);
});

test('changing orientation moves both cuts and removing a tile clears the surviving seam cut', () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 2, rows: 2, hexSize: 100, orientation: 'flat-top', gap: 2 });
    const first = grid.getCell(0, 0);
    const { cell: second, side } = grid.getActiveNeighbors(first).find(({ cell }) => cell.label === 'B1');
    const manual = { kind: 'cuts', depths: [0, 4, 7, 6, 0, 0] };
    assert.ok(grid.setCellShape(second, manual));
    assert.ok(grid.setCornerSeam(first, side, 10));

    assert.ok(grid.updateConfig({ orientation: 'pointy-top' }));
    const [seam] = grid.cornerSeams;
    assert.ok(seam);
    assert.notEqual(seam.side, side);
    const a = grid.getCell(seam.a.q, seam.a.r);
    const b = grid.getCell(seam.b.q, seam.b.r);
    assert.equal(a.label, 'A1');
    assert.equal(b.label, 'B1');
    assert.equal(getCellSideCutDepth(a, side, 100), 0);
    assert.equal(getCellSideCutDepth(b, oppositeSide(side), 100), 6);
    assert.equal(getCellSideCutDepth(a, seam.side, 100), 10);
    assert.equal(getCellSideCutDepth(b, oppositeSide(seam.side), 100), 10);
    assert.ok(grid.setCornerSeam(b, oppositeSide(seam.side), 12));
    assert.ok(grid.removeCell(a.q, a.r));
    assert.equal(grid.cornerSeams.length, 0);
    assert.deepEqual(b.shape, manual);
});

test('applying a split detaches the seam and keeps unrelated neighbor cuts', () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 2, rows: 1, orientation: 'pointy-top' });
    const a = grid.getCell(0, 0);
    const b = grid.getCell(1, 0);
    const cut = { kind: 'cuts', depths: [0, 4, 0, 0, 0, 0] };
    const split = { kind: 'split', axis: 2, positionMm: 80, trimMm: 5 };
    assert.ok(grid.setCellShape(b, cut));
    assert.ok(grid.setCornerSeam(a, 5, 10));
    assert.ok(grid.setCellShape(a, split));
    assert.equal(grid.cornerSeams.length, 0);
    assert.deepEqual(a.shape, split);
    assert.deepEqual(b.shape, cut);
    assert.equal(grid.setCornerSeam(a, 5, 10), false);
    assert.equal(grid.setCornerSeam(b, 2, 10), false);
    assert.deepEqual(a.shape, split);

    // Older layouts could keep a seam after the user replaced a cut with a split.
    assert.ok(grid.setCellShape(a, { kind: 'full' }));
    assert.ok(grid.setCornerSeam(a, 5, 10));
    a.shape = split;
    assert.ok(grid.removeCornerSeam(a, b));
    assert.deepEqual(a.shape, split);
    assert.deepEqual(b.shape, cut);
});

test('seam offsets propagate on every disconnected part of the layout', () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 5, rows: 1, orientation: 'pointy-top', gap: 0 });
    assert.ok(grid.removeCell(2, 0));
    assert.ok(grid.setCornerSeam(grid.getCell(0, 0), 5, 8));
    assert.ok(grid.setCornerSeam(grid.getCell(3, 0), 5, 12));
    const offsets = grid.getImageOffsets();
    assert.equal(offsets.get('1,0').x - offsets.get('0,0').x, -16);
    assert.equal(offsets.get('4,0').x - offsets.get('3,0').x, -24);
});

test('collinear seams apply one image shift at each shared edge', () => {
    const grid = new GridManager();
    grid.seedGrid({ columns: 2, rows: 3, orientation: 'pointy-top', gap: 0 });
    const top = grid.getAllCells().find(cell => cell.label === 'A1');
    const bottom = grid.getAllCells().find(cell => cell.label === 'A3');
    const shift = (offsets, { q, r }) => offsets.get(`${q + 1},${r}`).x - offsets.get(`${q},${r}`).x;
    assert.ok(grid.setCornerSeam(top, 5, 10));
    assert.ok(grid.setCornerSeam(bottom, 5, 10));
    const equal = grid.getImageOffsets();
    assert.equal(shift(equal, top), -20);
    assert.equal(shift(equal, bottom), -20);

    assert.ok(grid.setCornerSeam(bottom, 5, 16));
    const unequal = grid.getImageOffsets();
    assert.equal(shift(unequal, top), -20);
    assert.equal(shift(unequal, bottom), -32);
});
