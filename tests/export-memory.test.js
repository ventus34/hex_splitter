import test from 'node:test';
import assert from 'node:assert/strict';
import GridManager from '../js/grid-manager.js';
import ImageProcessor from '../js/image-processor.js';
import ExportManager from '../js/export-manager.js';
import { PROJECT_LIMITS } from '../js/project-validation.js';
import { i18n } from '../js/i18n.js';

function setupEnv(t, { columns = 2, rows = 2 } = {}) {
    const grid = new GridManager();
    grid.seedGrid({ columns, rows, hexSize: 100, orientation: 'pointy-top', gap: 2, dpi: 72 });
    const processor = new ImageProcessor();
    const exporter = new ExportManager(grid, processor);

    const bitmaps = [];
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
    globalThis.createImageBitmap = async source => {
        const entry = {
            width: source.width || source.naturalWidth,
            height: source.height || source.naturalHeight,
            closed: false,
            close() { this.closed = true; }
        };
        bitmaps.push(entry);
        return entry;
    };
    globalThis.document = {
        getElementById: () => null,
        dispatchEvent: () => true,
        createElement: tag => {
            if (tag !== 'canvas') return {};
            const canvas = {
                width: 0,
                height: 0,
                getContext: () => ({
                    clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
                    closePath() {}, clip() {}, fill() {}, fillRect() {}, translate() {}, rotate() {}, drawImage() {},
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

    return { grid, processor, exporter, bitmaps, saved, alerts };
}

function assignLargeRotatedImages(env) {
    return env.grid.getAllCells().map((cell, index) => {
        const id = `img_${index}`;
        // Simulate 25 MP originals whose 45-degree rotations each use nearly 50 MP.
        const image = {
            id, name: `${id}.png`, width: 5000, height: 5000, rotation: 45,
            imgElement: { src: id, width: 5000, height: 5000 },
            rotatedCanvas: { width: 7071, height: 7071 }
        };
        env.processor.images.set(id, image);
        env.grid.assignImageToCell(cell.q, cell.r, id, { x: 0, y: 0, w: 5000, h: 5000 });
        return image;
    });
}

test('createSnapshot + runExport lazily decodes and releases multi-image walls exceeding 150 MP combined', async t => {
    const env = setupEnv(t, { columns: 2, rows: 1 });
    // Two 10000x9000 images = 90 MP each -> 180 MP combined (> 150 MP limit), each < 150 MP.
    for (const [id, q] of [['img_1', 0], ['img_2', 1]]) {
        env.processor.images.set(id, {
            id,
            name: `${id}.png`,
            width: 10000,
            height: 9000,
            imgElement: { width: 10000, height: 9000, naturalWidth: 10000, naturalHeight: 9000 }
        });
        env.grid.assignImageToCell(q, 0, id, { x: 0, y: 0, w: 1000, h: 1000 });
    }
    assert.ok(90_000_000 * 2 > PROJECT_LIMITS.maxTotalImagePixels);

    const activeDuringRender = [];
    const result = await env.exporter.runExport({
        withImages: true,
        filename: 'test.zip',
        progress: 'generating_hex_images',
        generate: async (cell, _grid, proc) => {
            assert.ok(proc.getImage(cell.imageId)?.imgElement, 'source image decoded on demand');
            activeDuringRender.push(env.bitmaps.filter(b => !b.closed).length);
            return { name: `hex_${cell.label}.png`, blob: new Blob(['ok']) };
        }
    });

    assert.equal(env.alerts.length, 0);
    assert.equal(result.count, 2);
    assert.equal(env.bitmaps.length, 2);
    assert.deepEqual(activeDuringRender, [1, 1], 'only one image bitmap stays open at a time');
    assert.equal(env.bitmaps.every(b => b.closed), true, 'all bitmaps released after export');
});

test('single image exceeding maxTotalImagePixels is still rejected', async t => {
    const env = setupEnv(t, { columns: 1, rows: 1 });
    env.processor.images.set('huge', {
        id: 'huge',
        name: 'huge.png',
        width: 20000,
        height: 10000,
        imgElement: { width: 20000, height: 10000, naturalWidth: 20000, naturalHeight: 10000 }
    });
    env.grid.assignImageToCell(0, 0, 'huge', { x: 0, y: 0, w: 1000, h: 1000 });

    await assert.rejects(() => env.exporter.createSnapshot(true), err => err.message === i18n.t('export_too_large'));
});

test('exportSingleHex downloads only the selected hex and snapshots only its image', async t => {
    const env = setupEnv(t, { columns: 2, rows: 1 });
    env.processor.images.set('img_a', {
        id: 'img_a', name: 'a.png', width: 500, height: 500,
        imgElement: { width: 500, height: 500, naturalWidth: 500, naturalHeight: 500 }
    });
    env.processor.images.set('img_b', {
        id: 'img_b', name: 'b.png', width: 600, height: 600,
        imgElement: { width: 600, height: 600, naturalWidth: 600, naturalHeight: 600 }
    });
    env.grid.assignImageToCell(0, 0, 'img_a', { x: 0, y: 0, w: 500, h: 500 });
    env.grid.assignImageToCell(1, 0, 'img_b', { x: 0, y: 0, w: 600, h: 600 });

    const target = env.grid.getCell(1, 0);
    const result = await env.exporter.exportSingleHex(target);
    assert.equal(result.filename, 'hex_B1.png');
    assert.equal(env.saved.length, 1);
    assert.equal(env.saved[0].name, 'hex_B1.png');
    assert.equal(env.bitmaps.length, 1);
    assert.equal(env.bitmaps[0].width, 600);
    assert.equal(env.bitmaps[0].closed, true);
    assert.equal(env.exporter.busy, false);
});

test('exportSingleGroup downloads only the requested PNG group and snapshots only its images', async t => {
    const env = setupEnv(t, { columns: 4, rows: 1 });
    for (const [id, col, size] of [['img_0', 0, 400], ['img_1', 1, 500], ['img_2', 2, 600], ['img_3', 3, 700]]) {
        env.processor.images.set(id, {
            id, name: `${id}.png`, width: size, height: size,
            imgElement: { width: size, height: size, naturalWidth: size, naturalHeight: size }
        });
        env.grid.assignImageToCell(col, 0, id, { x: 0, y: 0, w: size, h: size });
    }
    env.grid.panelExport = {
        gapMm: 0,
        groups: [
            { id: 'g1', cells: [{ q: 0, r: 0 }, { q: 1, r: 0 }] },
            { id: 'g2', cells: [{ q: 2, r: 0 }, { q: 3, r: 0 }] }
        ]
    };

    const result = await env.exporter.exportSingleGroup('g2');
    assert.match(result.filename, /^panel_C1_D1_.*\.png$/);
    assert.equal(env.saved.length, 1);
    assert.equal(env.saved[0].name, result.filename);
    assert.deepEqual(env.bitmaps.map(b => b.width).sort((a, b) => a - b), [600, 700]);
    assert.equal(env.bitmaps.every(b => b.closed), true);
    assert.equal(env.exporter.busy, false);
});

test('downloading a single group loads its large sources on demand', async t => {
    const env = setupEnv(t, { columns: 4, rows: 1 });
    assignLargeRotatedImages(env);
    env.grid.panelExport.groups = [{
        id: 'large', cells: env.grid.getAllCells().map(({ q, r }) => ({ q, r }))
    }];

    const result = await env.exporter.exportSingleGroup('large');
    assert.match(result.filename, /^panel_A1_B1_C1_D1_.*.png$/);
    assert.equal(env.alerts.length, 0);
    assert.equal(env.saved.length, 1);
    assert.equal(env.bitmaps.length, 4);
    assert.ok(env.bitmaps.every(bitmap => bitmap.closed));
});

test('lazy ZIP snapshots keep original pixels through live image rotation and deletion', async t => {
    const env = setupEnv(t, { columns: 4, rows: 1 });
    const [, rotated, removed] = assignLargeRotatedImages(env);
    assert.ok(env.processor.rotateImage(removed.id, 0));
    const oldCanvas = rotated.rotatedCanvas;
    const oldImage = removed.imgElement;
    const snapshotSizes = [];
    const result = await env.exporter.runExport({
        filename: 'snapshot.zip',
        progress: 'generating_hex_images',
        withImages: true,
        generate: (cell, _grid, processor) => {
            const image = processor.getImage(cell.imageId);
            snapshotSizes.push(image.imgElement.width);
            if (snapshotSizes.length === 1) {
                assert.ok(env.processor.rotateImage(rotated.id, 90));
                env.processor.removeImage(removed.id);
                assert.equal(oldCanvas.width, 7071);
                assert.equal(oldImage.src, removed.id);
            }
            return { name: `hex_${cell.label}.png`, blob: new Blob(['ok']) };
        }
    });

    assert.equal(result.count, 4);
    assert.deepEqual(snapshotSizes, [7071, 7071, 5000, 7071]);
    assert.equal(oldCanvas.width, 0);
    assert.equal(oldImage.src, '');
    assert.equal(env.processor.getImage(rotated.id).rotation, 90);
    assert.equal(env.processor.getImage(removed.id), undefined);
    assert.equal(env.alerts.length, 0);
    assert.equal(env.saved.length, 1);
});

test('cancelling a lazy export releases deleted sources that were never copied', async t => {
    const env = setupEnv(t, { columns: 4, rows: 1 });
    const [, removed] = assignLargeRotatedImages(env);
    const oldCanvas = removed.rotatedCanvas;
    const result = await env.exporter.runExport({
        filename: 'snapshot.zip',
        progress: 'generating_hex_images',
        withImages: true,
        generate: cell => {
            env.processor.removeImage(removed.id);
            assert.equal(oldCanvas.width, 7071);
            assert.ok(env.exporter.cancel());
            return { name: `hex_${cell.label}.png`, blob: new Blob(['ok']) };
        }
    });

    assert.equal(result, undefined);
    assert.equal(oldCanvas.width, 0);
    assert.equal(env.bitmaps.length, 1);
    assert.equal(env.bitmaps[0].closed, true);
    assert.equal(env.saved.length, 0);
});
