import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { chromium, devices } from 'playwright';
import { createStaticServer } from '../server/static-server.js';
import { openInspectorTab, openProjectMenu } from './helpers/planner.js';

let server, browser, url;

before(async () => {
    server = createStaticServer({ root: fileURLToPath(new URL('../', import.meta.url)) });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    url = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL, headless: true });
});

after(async () => {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
});

async function open(t, options = {}) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, ...options });
    t.after(() => context.close());
    await context.addInitScript(() => {
        window.showSaveFilePicker = undefined;
        window.print = () => { window.templatePrintCalled = true; };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.goto(url);
    await page.waitForFunction(() => window.canEditProject?.());
    return page;
}

async function tilePoint(page, q, r) {
    return page.evaluate(async ({ q, r }) => {
        const { default: HexMath } = await import('/js/hex-math.js');
        const { hexSize, orientation, gap, stagger } = window.gridManager.config;
        const { x, y } = HexMath.axialToPixel(q, r, hexSize, orientation, gap, stagger);
        return window.planner.worldToScreen(x, y);
    }, { q, r });
}

async function clickTile(page, q, r, modifiers = []) {
    await page.locator('#planner-canvas').click({ position: await tilePoint(page, q, r), modifiers });
}

async function upload(page) {
    const svg = (name, color) => ({
        name, mimeType: 'image/svg+xml',
        buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="3000"><rect width="4000" height="3000" fill="${color}"/></svg>`)
    });
    await page.locator('#file-input').setInputFiles([svg('forest.svg', 'green'), svg('lake.svg', 'blue')]);
    await page.waitForFunction(() => document.querySelectorAll('.image-item').length === 2);
}

async function save(page, selector) {
    if (selector === '#btn-save-project') await openProjectMenu(page);
    else if (selector.startsWith('#btn-export-') && !selector.includes('coupons') && !selector.includes('accessories')) {
        await openInspectorTab(page, 'export');
    }
    const promised = page.waitForEvent('download');
    await page.locator(selector).click();
    const download = await promised;
    return { name: download.suggestedFilename(), bytes: await readFile(await download.path()) };
}

test('print report updates resolution and panel fit and uses the same frame IDs as the guide and the ZIP', async t => {
    const page = await open(t);
    await upload(page);
    await page.locator('#btn-mode-groups').click();
    await clickTile(page, 0, 0);
    await clickTile(page, 0, 1);
    await page.locator('#btn-panel-save').click();
    await openInspectorTab(page, 'export');
    await page.locator('#print-report > summary').click();
    await page.getByText('200 × 346.41 mm · Exceeds print bed', { exact: false }).waitFor();
    await page.locator('#print-panel-fit button').first().click();
    assert.equal(await page.evaluate(() => window.panelController.selected.size), 2);
    await page.locator('#btn-mode-grid').click();
    await clickTile(page, 0, 0);
    await page.locator('#chk-quality-overlay').check();
    await page.waitForFunction(() => /124\.7/.test(document.getElementById('quality-selection').textContent));
    await openInspectorTab(page, 'export');
    assert.match(await page.locator('#print-wall-size').textContent(), /660.21 × 615.56/);
    await page.locator('#bed-size-y').fill('400');
    await page.locator('#bed-size-y').press('Tab');
    await page.getByText('Fits at 0°', { exact: false }).waitFor();

    const archive = await JSZip.loadAsync((await save(page, '#btn-export-frame-grouped')).bytes, { checkCRC32: true });
    const csv = await archive.file('print-list.csv').async('string');
    const rows = csv.trim().split(/\r?\n/).slice(1).map(row => row.split(','));
    assert.equal(rows.reduce((sum, row) => sum + Number(row[2]), 0), 12);
    assert.ok(rows.every(([, filename]) => archive.file(filename)));
    await page.locator('[data-tab="tab-instructions"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-frame-model]').length === 12);
    const guide = await page.locator('[data-frame-model]').evaluateAll(nodes =>
        Object.fromEntries(nodes.map(node => [node.closest('tr').querySelector('th').textContent, node.dataset.frameModel])));
    for (const [id, , , codes] of rows) for (const code of codes.split(' ')) assert.equal(guide[code], id);
});

test('multi-select, locking, click assignment, paste and auto-fill cooperate with undo and reload', async t => {
    const page = await open(t);
    await upload(page);
    await page.locator('input[name="image-mode"][value="multi"]').evaluate(input => input.click());
    await page.locator('#btn-multiselect').click();
    await clickTile(page, 0, 0);
    await clickTile(page, 0, 1);
    assert.match(await page.locator('#planner-selection-count').textContent(), /2 selected/);
    await page.locator('#edit-photo').selectOption({ label: 'forest.svg' });
    await page.locator('#btn-zoom-in').click();
    const zoom = await page.evaluate(() => window.planner.zoom);
    await page.locator('[data-bulk-edit="photo"]').click();
    assert.equal(await page.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.imageId).length), 0);
    await page.locator('#btn-edit-apply').click();
    const assigned = () => page.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.imageId).length);
    assert.equal(await assigned(), 2);
    assert.equal(await page.evaluate(() => window.planner.zoom), zoom);
    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => window.gridManager.getActiveCells().every(cell => !cell.imageId));
    await page.locator('#btn-redo').click();
    await page.waitForFunction(() => window.gridManager.getActiveCells().filter(cell => cell.imageId).length === 2);
    await clickTile(page, 0, 0);
    await clickTile(page, 0, 1);
    await page.locator('#btn-edit-copy').click();
    await page.locator('#btn-edit-paste').click();
    await page.locator('#edit-paste-column').fill('5');
    await page.locator('#btn-edit-apply').click();
    assert.equal(await assigned(), 4);
    await page.locator('[data-bulk-edit="lock"]').click();
    await page.locator('#btn-edit-apply').click();
    await page.locator('[data-bulk-edit="remove"]').click();
    assert.match(await page.locator('#edit-preview-status').textContent(), /Unlock the affected tiles/);
    await page.locator('#btn-edit-auto-photo').click();
    assert.match(await page.locator('#edit-preview-status').textContent(), /Assign 2 photos/);
    await page.locator('#btn-edit-apply').click();
    assert.equal(await assigned(), 6);
    const backup = await save(page, '#btn-save-project');
    const saved = await JSZip.loadAsync(backup.bytes);
    assert.ok(Object.keys(saved.files).length >= 3);
    await page.reload();
    await page.waitForFunction(() => window.canEditProject?.());
    assert.equal(await assigned(), 6);
    assert.equal(await page.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.locked).length), 2);
    const imported = await open(t);
    await imported.locator('#project-file-input').setInputFiles({
        name: backup.name, mimeType: 'application/zip', buffer: backup.bytes
    });
    await imported.waitForFunction(() => window.canEditProject?.() &&
        window.gridManager.getActiveCells().filter(cell => cell.locked).length === 2);
    assert.equal(await imported.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.imageId).length), 6);
});

test('mobile click assignment works with shared crops and keyboard selection remains separate from panel editing', async t => {
    const page = await open(t, devices['iPhone 13']);
    await upload(page);
    await page.locator('input[name="image-mode"][value="span"]').evaluate(input => input.click());
    await page.locator('#selection-tools > summary').tap();
    await page.locator('#edit-photo').selectOption({ label: 'forest.svg' });
    await page.locator('#btn-edit-pick-photo').tap();
    const canvas = page.locator('#planner-canvas');
    await canvas.tap({ position: await tilePoint(page, 0, 0) });
    await canvas.tap({ position: await tilePoint(page, 0, 1) });
    assert.equal(await page.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.groupId).length), 2);
    await page.locator('#btn-edit-pick-photo').tap();
    await page.locator('#btn-multiselect').tap();
    await canvas.tap({ position: await tilePoint(page, 0, 0) });
    await canvas.press('ArrowDown');
    await canvas.press('Space');
    assert.match(await page.locator('#planner-selection-count').textContent(), /2 selected/);
    await page.locator('#btn-mode-groups').tap();
    await canvas.tap({ position: await tilePoint(page, 0, 0) });
    assert.equal(await page.evaluate(() => window.panelController.selected.size), 1);
    assert.match(await page.locator('#planner-selection-count').textContent(), /2 selected/);
});

test('rectangle selection and modifiers share one bulk shape action, and Escape clears selection', async t => {
    const page = await open(t);
    await clickTile(page, 0, 0);
    await clickTile(page, 0, 1, ['Shift']);
    assert.match(await page.locator('#planner-selection-count').textContent(), /2 selected/);
    await page.locator('#planner-canvas').press('Escape');
    const canvas = page.locator('#planner-canvas');
    const view = await canvas.boundingBox();
    const a = await tilePoint(page, 0, 0), b = await tilePoint(page, 1, 0);
    await page.keyboard.down('Shift');
    await page.mouse.move(view.x + Math.min(a.x, b.x) - 5, view.y + Math.min(a.y, b.y) - 5);
    await page.mouse.down();
    await page.mouse.move(view.x + Math.max(a.x, b.x) + 5, view.y + Math.max(a.y, b.y) + 5, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    assert.match(await page.locator('#planner-selection-count').textContent(), /2 selected/);
    await page.locator('#hex-shape-editor > summary').click();
    await page.locator('#hex-shape-mode').selectOption('half');
    await page.locator('[data-bulk-edit="shape"]').click();
    await page.locator('#btn-edit-apply').click();
    assert.equal(await page.evaluate(() => window.gridManager.getActiveCells().filter(cell => cell.shape.kind === 'half').length), 2);
    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => window.gridManager.getActiveCells().every(cell => cell.shape.kind === 'full'));
});

test('changing orientation preserves selected tile labels before a bulk edit', async t => {
    const page = await open(t);
    await page.locator('#btn-multiselect').click();
    await clickTile(page, 1, 1);
    await clickTile(page, 2, 0);
    await page.locator('#hex-orientation').selectOption('pointy-top');
    await page.locator('[data-bulk-edit="lock"]').click();
    assert.match(await page.locator('#edit-preview-status').textContent(), /B2, C2/);
    await page.locator('#btn-edit-apply').click();
    assert.deepEqual(await page.evaluate(() => gridManager.getActiveCells().filter(cell => cell.locked)
        .map(cell => cell.label).sort()), ['B2', 'C2']);
});

test('single-image editing pastes the current photo, restores omitted artwork and exports after expanding a locked wall', async t => {
    const page = await open(t);
    await upload(page);
    await clickTile(page, 0, 0);
    await page.locator('#selection-tools > summary').click();
    await page.locator('#btn-edit-copy').click();
    await page.locator('#select-main-image').selectOption({ label: 'lake.svg' });
    await page.locator('#btn-edit-paste').click();
    await page.locator('#edit-paste-column').fill('5');
    await page.locator('#btn-edit-apply').click();
    assert.equal(await page.evaluate(() => gridManager.getCell(4, -2).imageId),
        await page.locator('#select-main-image').inputValue());
    await page.locator('[data-bulk-edit="omit"]').click();
    await page.locator('#btn-edit-apply').click();
    assert.equal(await page.evaluate(() => gridManager.getCell(4, -2).skipArtwork), true);
    await page.locator('[data-bulk-edit="restore"]').click();
    await page.locator('#btn-edit-apply').click();
    assert.equal(await page.evaluate(() => gridManager.getCell(4, -2).imageId),
        await page.locator('#select-main-image').inputValue());

    await page.locator('#grid-cols').fill('1');
    await page.locator('#grid-rows').fill('1');
    await page.locator('#hex-size').fill('40');
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#btn-create-grid').click();
    await clickTile(page, 0, 0);
    const crop = await page.evaluate(() => gridManager.getCell(0, 0).cropRegion);
    await page.locator('[data-bulk-edit="lock"]').click();
    await page.locator('#btn-edit-apply').click();
    await page.locator('#hex-neighbor-actions').getByRole('button', { name: /A2/ }).click();
    assert.deepEqual(await page.evaluate(() => gridManager.getCell(0, 0).cropRegion), crop);
    await clickTile(page, 0, 1);
    const { bytes } = await save(page, '#btn-download-hex');
    const center = await page.evaluate(async base64 => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))]));
        const context = new OffscreenCanvas(1, 1).getContext('2d');
        context.drawImage(bitmap, Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1, 0, 0, 1, 1);
        bitmap.close();
        return [...context.getImageData(0, 0, 1, 1).data];
    }, bytes.toString('base64'));
    assert.deepEqual(center, [0, 0, 255, 255]);
});

test('wall proposal, editable printer groups and the browser PDF keep their final dimensions', async t => {
    const page = await open(t);
    await page.locator('details:has(#fit-wall-controls) > summary').click();
    await page.locator('#fit-wall-width').fill('430');
    await page.locator('#fit-wall-height').fill('380');
    await page.locator('#btn-fit-current').click();
    await page.locator('#fit-wall-options button').first().waitFor();
    assert.equal(await page.locator('#hex-size').inputValue(), '100');
    await page.locator('#fit-wall-options button').first().click();
    assert.ok(Number(await page.locator('#hex-size').inputValue()) < 100);
    await openInspectorTab(page, 'panels');
    await page.locator('#panel-groups-section summary').click();
    await page.locator('#btn-auto-panel').click();
    await page.locator('.auto-panel-row').first().waitFor();
    assert.equal(await page.evaluate(() => window.gridManager.panelExport.groups.length), 0);
    await page.locator('.auto-panel-row .form-input').first().fill('bad code');
    await page.locator('.auto-panel-row .form-input').first().press('Tab');
    assert.match(await page.locator('.auto-panel-row label span').first().textContent(), /available tile codes/);
    await page.locator('#btn-auto-panel-apply').click();
    assert.ok(await page.evaluate(() => window.gridManager.panelExport.groups.length > 0));
    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => window.gridManager.panelExport.groups.length === 0);
    await page.locator('#btn-redo').click();
    await page.waitForFunction(() => window.gridManager.panelExport.groups.length > 0);
    await page.locator('[data-tab="tab-instructions"]').click();
    for (const paper of ['a4', 'a3']) {
        await page.locator('#btn-mount-template').click();
        await page.locator('#mount-template-paper').selectOption(paper);
        await page.locator('#btn-mount-template-print').click();
        assert.ok(await page.evaluate(() => window.templatePrintCalled));
        const count = await page.locator('.mount-template-page').count();
        assert.equal(await page.locator('.mount-template-page [data-mm="100"]').count(), count);
        await page.emulateMedia({ media: 'print' });
        const ruler = await page.locator('.mount-template-page [data-mm="100"]').first().evaluate(node => node.getBoundingClientRect().width);
        assert.ok(Math.abs(ruler * 25.4 / 96 - 100) < 0.1);
        const pdf = Buffer.from(await page.pdf({ preferCSSPageSize: true })).toString('latin1');
        const boxes = [...pdf.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)];
        assert.equal(boxes.length, count);
        const [width, height] = paper === 'a4' ? [210, 297] : [297, 420];
        for (const box of boxes) {
            assert.ok(Math.abs(Number(box[1]) * 25.4 / 72 - width) < 0.6);
            assert.ok(Math.abs(Number(box[2]) * 25.4 / 72 - height) < 0.6);
        }
        await page.emulateMedia({ media: 'screen' });
        await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    }
});

test('underside preview uses the same engraved frame model as 3MF and can export samples and accessories', async t => {
    const page = await open(t);
    await openInspectorTab(page, 'frames');
    await page.locator('#frame-type').selectOption('backing');
    await page.locator('details:has(#frame-solid-options) > summary').click();
    await page.locator('#frame-engrave').check();
    await page.locator('#frame-magnet-diameter').fill('8');
    await page.locator('#frame-magnet-diameter').press('Tab');
    await page.locator('#frame-wire-diameter').fill('4');
    await page.locator('#frame-wire-diameter').press('Tab');
    await page.locator('#btn-frame-workshop').click();
    await page.locator('#btn-frame-model-bottom').click();
    const colored = await page.locator('#frame-model-canvas').evaluate(canvas =>
        canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((value, i) => (i % 4 === 3) && value > 200));
    assert.ok(colored);
    await page.locator('#frame-workshop-kind').selectOption('coupon');
    await page.locator('#frame-workshop-clearance').selectOption('0.4');
    await page.locator('#btn-frame-apply-clearance').click();
    assert.equal(await page.locator('#frame-clearance').inputValue(), '0.4');
    const samples = await JSZip.loadAsync((await save(page, '#btn-export-frame-coupons')).bytes, { checkCRC32: true });
    assert.equal(Object.keys(samples.files).length, 6);
    assert.ok(samples.file('clearance_reference.stl'));
    assert.ok(samples.file('clearance_0.4mm_4dots.stl'));
    await page.locator('#btn-frame-workshop').click();
    await page.locator('#frame-accessory-options > summary').click();
    const mounting = await JSZip.loadAsync((await save(page, '#btn-export-frame-accessories')).bytes, { checkCRC32: true });
    assert.ok(Object.keys(mounting.files).some(name => name.startsWith('bridge_')));
    assert.ok(mounting.file('spacer_2mm.stl'));
    const published = await save(page, '#btn-export-frame-3mf');
    assert.match(published.name, /\.3mf$/);
    const archive = await JSZip.loadAsync(published.bytes, { checkCRC32: true });
    const model = await archive.file('3D/3dmodel.model').async('string');
    assert.equal([...model.matchAll(/<item /g)].length, 12);
    assert.equal([...model.matchAll(/<object /g)].length, 12, 'tile engraving keeps frame models distinct');
    await page.reload();
    await page.waitForFunction(() => window.canEditProject?.());
    assert.equal(await page.locator('#frame-engrave').isChecked(), true);
    assert.equal(await page.locator('#frame-type').inputValue(), 'backing');
    assert.equal(await page.locator('#frame-magnet-diameter').inputValue(), '8');
});

test('cancelling an active grouped STL export aborts the destination before it can commit', async t => {
    const page = await open(t);
    await page.evaluate(() => {
        window.archive = { writes: 0, closed: 0, aborted: 0 };
        window.showSaveFilePicker = async () => ({
            createWritable: async () => new WritableStream({
                write() {
                    if (window.archive.writes++ === 0) return new Promise(resolve => { window.releaseArchive = resolve; });
                },
                close() { window.archive.closed++; },
                abort() { window.archive.aborted++; }
            })
        });
    });
    await openInspectorTab(page, 'export');
    await page.locator('#btn-export-frame-grouped').click();
    await page.waitForFunction(() => window.archive.writes > 0);
    await page.locator('#btn-cancel-export').click();
    await page.evaluate(() => window.releaseArchive());
    await page.locator('#export-progress-wrapper').waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.archive), { writes: 1, closed: 0, aborted: 1 });
});
