import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createStaticServer } from '../server/static-server.js';
import { waitForAsyncPageCondition } from './helpers/poll.js';
import { openPhotoTools, openProjectMenu, plannerCellPosition, setPhotoValue } from './helpers/planner.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#e22"/></svg>'
);

let server;
let browser;
let baseUrl;
let context;
let page;

before(async () => {
    server = createStaticServer({ root: repoRoot });
    await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolveListen);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const launchOptions = { headless: true };
    if (process.env.CHROME_CHANNEL) launchOptions.channel = process.env.CHROME_CHANNEL;
    browser = await chromium.launch(launchOptions);
});

after(async () => {
    await browser?.close();
    if (server?.listening) await new Promise(resolveClose => server.close(resolveClose));
});

beforeEach(async () => {
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(
        window.gridManager && window.imageProcessor && window.gridManager.getAllCells().length > 0
    ));
    await page.waitForFunction(() => document.querySelector('#planner-canvas')?.width > 0);
});

afterEach(async () => {
    await context?.close();
    context = undefined;
});

async function setNumber(selector, value) {
    await page.locator(selector).fill(String(value));
    await page.locator(selector).dispatchEvent('input');
}

async function uploadImage(name = 'history-fixture.svg') {
    await page.locator('#file-input').setInputFiles({ name, mimeType: 'image/svg+xml', buffer: svg });
    await page.waitForFunction(() => document.querySelectorAll('.image-item').length > 0);
    await page.waitForFunction(() => window.imageProcessor?.getAllImages().length > 0);
}

async function imageRecords() {
    return page.evaluate(async () => {
        const { default: ProjectStore } = await import('/js/project-store.js');
        return (await ProjectStore.getAll()).map(({ id, name, rotation, zoom }) => ({ id, name, rotation, zoom }));
    });
}

async function waitForImageTransforms(rotation, zoom) {
    await page.waitForFunction(({ rotation: expectedRotation, zoom: expectedZoom }) => {
        const image = window.imageProcessor?.getAllImages()?.[0];
        return image && (image.rotation ?? 0) === expectedRotation && (image.zoom ?? 1) === expectedZoom;
    }, { rotation, zoom });
    await waitForAsyncPageCondition(page, async ({ rotation: expectedRotation, zoom: expectedZoom }) => {
        const { default: ProjectStore } = await import('/js/project-store.js');
        const image = (await ProjectStore.getAll())[0];
        return image && image.rotation === expectedRotation && image.zoom === expectedZoom;
    }, { rotation, zoom });
}

async function gridState() {
    return page.evaluate(() => ({
        columns: window.gridManager.config.columns,
        rows: window.gridManager.config.rows,
        cells: window.gridManager.getAllCells().map(({ q, r, enabled }) => ({ q, r, enabled }))
    }));
}

async function setHistoryButtonsState(canUndo, canRedo) {
    await page.waitForFunction(({ canUndo: expectedUndo, canRedo: expectedRedo }) => {
        const undo = document.getElementById('btn-undo');
        const redo = document.getElementById('btn-redo');
        return undo && redo && undo.disabled === !expectedUndo && redo.disabled === !expectedRedo;
    }, { canUndo, canRedo });
}

test('starter dimensions take effect on create and undo restores the existing layout', async () => {
    const initial = await gridState();
    await setNumber('#grid-cols', 2);
    await setNumber('#grid-rows', 2);
    assert.deepEqual(await gridState(), initial);

    page.once('dialog', dialog => dialog.accept());
    await page.locator('#btn-create-grid').click();
    await page.waitForFunction(() => window.gridManager.cells.size === 4);
    const edited = await gridState();
    assert.deepEqual([edited.columns, edited.rows], [2, 2]);

    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => window.gridManager.cells.size === 12);
    assert.deepEqual(await gridState(), initial);
    await page.locator('#btn-redo').click();
    await page.waitForFunction(() => window.gridManager.cells.size === 4);
    assert.deepEqual(await gridState(), edited);
});

test('keyboard removal requires confirmation and is undoable', async () => {
    const canvas = page.locator('#planner-canvas');
    await canvas.focus();
    await page.keyboard.press('Space');
    page.once('dialog', dialog => dialog.dismiss());
    await page.keyboard.press('Delete');
    assert.equal((await gridState()).cells.length, 12);
    page.once('dialog', dialog => dialog.accept());
    await page.keyboard.press('Delete');
    await page.waitForFunction(() => window.gridManager.cells.size === 11);

    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => window.gridManager.cells.size === 12);
    await page.keyboard.press('Control+y');
    await page.waitForFunction(() => window.gridManager.cells.size === 11);
    await page.locator('#grid-rows').focus();
    await page.keyboard.press('Control+z');
    assert.equal((await gridState()).cells.length, 11, 'Ctrl+Z in a numeric input must not undo the project');

    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => window.gridManager.cells.size === 12);
    await setHistoryButtonsState(false, true);
});

test('rotation and zoom undo as separate edits and restore IndexedDB values', async () => {
    await uploadImage();
    await setHistoryButtonsState(false, false);

    await openPhotoTools(page);
    await setPhotoValue(page, 'rotation', 90);
    await waitForImageTransforms(90, 1);
    await setHistoryButtonsState(true, false);

    await page.evaluate(async () => {
        const { default: store } = await import('/js/project-store.js');
        const updateZoom = store.updateZoom.bind(store);
        const gate = new Promise(resolve => { window.__finishZoomWrite = resolve; });
        store.updateZoom = async (...args) => {
            window.__zoomWritePending = true;
            await gate;
            return updateZoom(...args);
        };
    });
    await setPhotoValue(page, 'zoom', 200);
    await page.waitForFunction(() => window.__zoomWritePending);
    await page.locator('#btn-undo').click();
    await setHistoryButtonsState(false, false);
    await page.evaluate(() => window.__finishZoomWrite());
    await setHistoryButtonsState(true, true);
    await waitForImageTransforms(90, 1);

    await page.locator('#btn-undo').click();
    await waitForImageTransforms(0, 1);
    assert.equal((await imageRecords()).length, 1);

    await page.locator('#btn-redo').click();
    await waitForImageTransforms(90, 1);
    await page.keyboard.press('Control+Shift+z');
    await waitForImageTransforms(90, 2);
    assert.deepEqual(
        (({ rotation, zoom }) => ({ rotation, zoom }))((await imageRecords())[0]),
        { rotation: 90, zoom: 2 }
    );
});

test('zooming the wall from a hex saves the photo zoom and the recalculated crop', async () => {
    await uploadImage();
    const cropWidth = () => window.gridManager.getActiveCells()[0].cropRegion?.w;
    await page.waitForFunction(cropWidth);
    const originalWidth = await page.evaluate(cropWidth);

    await openPhotoTools(page);
    await setPhotoValue(page, 'zoom', 200);
    await waitForImageTransforms(0, 2);
    assert.equal(await page.locator('#planner-photo-zoom').inputValue(), '200');
    assert.equal(await page.evaluate(cropWidth), originalWidth / 2);
    await waitForAsyncPageCondition(page, async expectedWidth => {
        const { default: store } = await import('/js/project-store.js');
        const layout = await store.getLayout();
        return layout?.grid.singleImageScale === 2 && layout.cells[0].cropRegion?.w === expectedWidth;
    }, originalWidth / 2);

    await page.locator('#btn-undo').click();
    await waitForImageTransforms(0, 1);
    assert.equal(await page.evaluate(cropWidth), originalWidth);
    await openPhotoTools(page);
    assert.equal(await page.locator('#planner-photo-zoom').inputValue(), '100');
});

test('adding or removing library images resets history without resurrecting deleted assets', async () => {
    await setNumber('#grid-cols', 2);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#btn-create-grid').click();
    await page.waitForFunction(() => window.gridManager.config.columns === 2);
    await setHistoryButtonsState(true, false);

    await uploadImage('first.svg');
    await setHistoryButtonsState(false, false);
    await setNumber('#grid-rows', 2);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#btn-create-grid').click();
    await page.waitForFunction(() => window.gridManager.config.rows === 2);
    await setHistoryButtonsState(true, false);

    await uploadImage('second.svg');
    await page.waitForFunction(() => document.querySelectorAll('.image-item').length === 2);
    await setHistoryButtonsState(false, false);

    await page.locator('.image-item').last().locator('.btn-remove-image').click();
    await page.waitForFunction(() => document.querySelectorAll('.image-item').length === 1);
    await setHistoryButtonsState(false, false);
    await page.keyboard.press('Control+z');

    assert.equal(await page.locator('.image-item').count(), 1);
    assert.equal((await imageRecords()).length, 1);
    assert.equal((await gridState()).rows, 2);
});

test('a continuous image positioning drag is a single undo and redo step', async () => {
    await uploadImage();
    await page.locator('#btn-mode-image').click();
    const canvas = page.locator('#planner-canvas');
    const box = await canvas.boundingBox();
    assert.ok(box);
    const point = await plannerCellPosition(page);
    const startX = box.x + point.x;
    const startY = box.y + point.y;

    const originalOffset = await page.evaluate(() => window.gridManager.config.singleImageOffsetX || 0);
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 20, startY + 5, { steps: 2 });
    await page.mouse.move(startX + 45, startY + 10, { steps: 3 });
    await page.mouse.up();

    await page.waitForFunction(value => (window.gridManager.config.singleImageOffsetX || 0) !== value, originalOffset);
    const finalOffset = await page.evaluate(() => window.gridManager.config.singleImageOffsetX || 0);
    assert.ok(finalOffset > originalOffset);

    await page.locator('#btn-undo').click();
    await page.waitForFunction(value => (window.gridManager.config.singleImageOffsetX || 0) === value, originalOffset);
    await page.locator('#btn-redo').click();
    await page.waitForFunction(value => (window.gridManager.config.singleImageOffsetX || 0) === value, finalOffset);
});

test('a tile opens a translucent full-photo preview and keyboard nudging affects only its crop', async () => {
    await page.locator('input[name="image-mode"][value="multi"]').locator('..').click();
    await uploadImage();
    const canvas = page.locator('#planner-canvas');
    const imageCard = page.locator('.image-item');
    for (const label of ['A1', 'A2']) {
        await imageCard.dragTo(canvas, { targetPosition: await plannerCellPosition(page, label) });
    }
    await page.waitForFunction(() => window.gridManager.getActiveCells().filter(cell => cell.imageId).length === 2);

    const readPixels = () => page.evaluate(async () => {
        const { default: HexMath } = await import('/js/hex-math.js');
        const { planner, gridManager: grid } = window;
        const cell = grid.getActiveCells().find(item => item.label === 'A1');
        const { hexSize, orientation, gap, stagger } = grid.config;
        const center = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
        const size = HexMath.getHexDimensions(hexSize, orientation);
        planner.render();
        return [0, 0.62].map(fraction => {
            const point = planner.worldToScreen(center.x + size.width * fraction, center.y + size.height * 0.2);
            return [...planner.ctx.getImageData(Math.round(point.x), Math.round(point.y), 1, 1).data];
        });
    });
    const tools = page.locator('#planner-photo-tools');
    assert.ok(await tools.isHidden());
    await openPhotoTools(page);
    assert.equal(await imageCard.locator('input').count(), 0);
    const [inside, outside] = await readPixels();
    assert.deepEqual(inside, [238, 34, 34, 255]);
    assert.ok(outside[0] > 170 && outside[3] > 50 && outside[3] < 160, `expected translucent artwork outside the hex, got ${outside}`);

    const readCrops = () => page.evaluate(() => ['A1', 'A2'].map(label =>
        window.gridManager.getActiveCells().find(item => item.label === label).cropRegion));
    const original = await readCrops();
    await page.locator('#planner-photo-move').press('ArrowRight');
    const moved = await readCrops();
    assert.ok(moved[0].x < original[0].x);
    assert.deepEqual(moved[1], original[1]);
    await page.locator('#planner-photo-move').press('Escape');
    assert.ok(await tools.isHidden());
    const [, closed] = await readPixels();
    assert.ok(closed[3] < 50, `preview is still drawn after closing: ${closed}`);
});

test('a touch drag on the board controls moves a whole photo group and discards a cancelled gesture', async () => {
    await context.close();
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, isMobile: true, hasTouch: true });
    page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.canEditProject?.());
    await page.locator('input[name="image-mode"][value="span"]').locator('..').click();
    await uploadImage();
    for (const label of ['A1', 'A2']) {
        await page.locator('.image-item').dragTo(page.locator('#planner-canvas'), {
            targetPosition: await plannerCellPosition(page, label)
        });
    }
    await page.waitForFunction(() => window.gridManager.getActiveCells().filter(cell => cell.groupId).length === 2);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.getElementById('planner-canvas').width === 390);

    const canvas = await page.locator('#planner-canvas').boundingBox();
    const selected = await plannerCellPosition(page);
    await page.touchscreen.tap(canvas.x + selected.x, canvas.y + selected.y);
    const tools = page.locator('#planner-photo-tools');
    await tools.waitFor({ state: 'visible' });
    const toolbar = await tools.boundingBox();
    assert.ok(toolbar.x >= 0 && toolbar.x + toolbar.width <= 390);
    await page.getByRole('button', { name: 'Zoom in on photo' }).tap();
    await page.waitForFunction(() => window.gridManager.getActiveCells().filter(cell => cell.groupZoom === 1.1).length === 2);

    const move = await page.locator('#planner-photo-move').boundingBox();
    const session = await page.context().newCDPSession(page);
    const x = Math.round(move.x + move.width / 2);
    const y = Math.round(move.y + move.height / 2);
    const drag = async type => {
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 24, y }] });
        await session.send('Input.dispatchTouchEvent', { type, touchPoints: [] });
    };
    const shifts = () => page.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.groupId).map(cell => cell.groupShiftX));
    assert.deepEqual(await shifts(), [0, 0]);
    await drag('touchCancel');
    assert.deepEqual(await shifts(), [0, 0]);
    await drag('touchEnd');
    const moved = await shifts();
    assert.ok(moved[0] > 0);
    assert.equal(moved[0], moved[1]);
});

test('clearing an empty project starts a fresh history', async () => {
    await setNumber('#grid-cols', 2);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#btn-create-grid').click();
    await setHistoryButtonsState(true, false);
    await openProjectMenu(page);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#btn-reset-project').click();
    await page.waitForFunction(() => window.gridManager.config.columns === 4);
    await setHistoryButtonsState(false, false);
});
