import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createStaticServer } from '../server/static-server.js';
import { openPhotoTools, plannerCellPosition } from './helpers/planner.js';

let server;
let browser;
let baseUrl;

const sampleSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240">' +
    '<rect width="400" height="240" fill="#1e293b"/>' +
    '<circle cx="200" cy="120" r="80" fill="#38bdf8"/>' +
    '</svg>'
);

before(async () => {
    server = createStaticServer({ root: fileURLToPath(new URL('../', import.meta.url)) });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    const launchOptions = { headless: true };
    if (process.env.CHROME_CHANNEL) launchOptions.channel = process.env.CHROME_CHANNEL;
    browser = await chromium.launch(launchOptions);
});

after(async () => {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
});

async function openWithImage(t, mode = 'single') {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.canEditProject?.() && document.querySelector('#planner-canvas')?.width > 0);
    if (mode !== 'single') {
        await page.locator(`input[name="image-mode"][value="${mode}"]`).evaluate(input => input.click());
    }
    await page.locator('#file-input').setInputFiles({
        name: 'handles-fixture.svg',
        mimeType: 'image/svg+xml',
        buffer: sampleSvg
    });
    await page.waitForFunction(() => window.imageProcessor?.getAllImages().length === 1);
    return page;
}

async function dragOnCanvas(page, from, to, { shift = false, release = true } = {}) {
    const box = await page.locator('#planner-canvas').boundingBox();
    assert.ok(box);
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.move(box.x + from.x, box.y + from.y);
    await page.mouse.down();
    await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 6 });
    if (release) await page.mouse.up();
    if (shift) await page.keyboard.up('Shift');
}

test('corner handle drag zooms photo with single-step undo/redo and persists to IndexedDB', async t => {
    const page = await openWithImage(t);
    for (let i = 0; i < 4; i++) await page.locator('#btn-zoom-out').click();
    await openPhotoTools(page, 'B2');

    const handles = await page.evaluate(() => window.planner.photoEditor.getHandles());
    assert.ok(handles && handles.corners.length === 4);
    const nw = handles.corners[0];
    const target = {
        x: handles.center.x + (nw.x - handles.center.x) * 1.5,
        y: handles.center.y + (nw.y - handles.center.y) * 1.5
    };

    await dragOnCanvas(page, nw, target);
    await page.waitForFunction(() => (window.imageProcessor.getAllImages()[0]?.zoom ?? 1) > 1.2);
    const zoomed = await page.evaluate(() => window.imageProcessor.getAllImages()[0].zoom);
    assert.ok(zoomed > 1.2 && zoomed <= 5, `unexpected zoom: ${zoomed}`);
    assert.equal(await page.locator('#planner-photo-zoom').inputValue(), String(Math.round(zoomed * 100)));

    await page.waitForFunction(async expected => {
        const { default: ProjectStore } = await import('/js/project-store.js');
        const records = await ProjectStore.getAll();
        return Math.abs((records[0]?.zoom ?? 1) - expected) < 1e-6;
    }, zoomed);

    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => (window.imageProcessor.getAllImages()[0]?.zoom ?? 1) === 1);
    await page.locator('#btn-redo').click();
    await page.waitForFunction(expected => Math.abs((window.imageProcessor.getAllImages()[0]?.zoom ?? 1) - expected) < 1e-6, zoomed);
});

test('rotation knob drag rotates live with Shift 15-degree snap and single-step undo', async t => {
    const page = await openWithImage(t);
    await openPhotoTools(page, 'B2');

    const handles = await page.evaluate(() => window.planner.photoEditor.getHandles());
    const knob = handles.rotateKnob;
    const dx = knob.x - handles.center.x;
    const dy = knob.y - handles.center.y;
    const rad = (44 * Math.PI) / 180;
    const target = {
        x: handles.center.x + dx * Math.cos(rad) - dy * Math.sin(rad),
        y: handles.center.y + dx * Math.sin(rad) + dy * Math.cos(rad)
    };

    await dragOnCanvas(page, knob, target, { shift: true });
    await page.waitForFunction(() => (window.imageProcessor.getAllImages()[0]?.rotation ?? 0) === 45);
    const rotated = await page.evaluate(() => ({
        rotation: window.imageProcessor.getAllImages()[0].rotation,
        hasRotatedCanvas: Boolean(window.imageProcessor.getAllImages()[0].rotatedCanvas)
    }));
    assert.equal(rotated.rotation, 45);
    assert.equal(rotated.hasRotatedCanvas, true);

    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => (window.imageProcessor.getAllImages()[0]?.rotation ?? 0) === 0);
});

test('Escape cancels a mid-drag corner zoom without mutating committed zoom', async t => {
    const page = await openWithImage(t);
    for (let i = 0; i < 4; i++) await page.locator('#btn-zoom-out').click();
    await openPhotoTools(page, 'B2');

    const handles = await page.evaluate(() => window.planner.photoEditor.getHandles());
    const se = handles.corners[2];
    const target = {
        x: handles.center.x + (se.x - handles.center.x) * 1.6,
        y: handles.center.y + (se.y - handles.center.y) * 1.6
    };

    await dragOnCanvas(page, se, target, { release: false });
    assert.equal(await page.evaluate(() => Boolean(window.planner.photoEditor.drag)), true);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.planner.photoEditor.drag), null);
    assert.equal(await page.evaluate(() => window.imageProcessor.getAllImages()[0].zoom ?? 1), 1);
    assert.equal(await page.locator('#planner-photo-zoom').inputValue(), '100');
});

test('span mode corner zoom updates groupZoom and locked tiles block handle dragging', async t => {
    const page = await openWithImage(t, 'span');
    const canvas = page.locator('#planner-canvas');
    const imageCard = page.locator('.image-item').first();
    for (const label of ['A1', 'A2']) {
        await imageCard.dragTo(canvas, { targetPosition: await plannerCellPosition(page, label) });
    }
    await page.waitForFunction(() => window.gridManager.getActiveCells().filter(c => c.groupId).length === 2);

    await openPhotoTools(page, 'A1');
    const handles = await page.evaluate(() => window.planner.photoEditor.getHandles());
    const ne = handles.corners[1];
    await dragOnCanvas(page, ne, {
        x: handles.center.x + (ne.x - handles.center.x) * 1.4,
        y: handles.center.y + (ne.y - handles.center.y) * 1.4
    });
    await page.waitForFunction(() => window.gridManager.getActiveCells().filter(c => (c.groupZoom ?? 1) > 1.2).length === 2);

    const zoomBeforeLock = await page.evaluate(() => window.imageProcessor.getAllImages()[0].zoom);
    await page.locator('#btn-multiselect').click();
    await canvas.click({ position: await plannerCellPosition(page, 'A1') });
    await page.locator('[data-bulk-edit="lock"]').click();
    await page.locator('#btn-edit-apply').click();
    await page.locator('#btn-multiselect').click();
    await openPhotoTools(page, 'A1');
    assert.equal(await page.evaluate(() => window.planner.photoEditor.getHandles()), null);
    assert.equal(await page.evaluate(() => window.imageProcessor.getAllImages()[0].zoom), zoomBeforeLock);
});
