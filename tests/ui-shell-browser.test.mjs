import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createStaticServer } from '../server/static-server.js';
import { openInspectorTab, openProjectMenu } from './helpers/planner.js';

let server;
let browser;
let baseUrl;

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

async function openApp(t, contextOptions = {}) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...contextOptions });
    t.after(() => context.close());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.gridManager && window.planner && window.preview));
    await page.waitForFunction(() => window.projectSession?.state === 'owner' || window.projectSession?.state === 'readonly');
    await page.waitForFunction(() => document.querySelector('#planner-canvas')?.width > 0);
    return page;
}

test('project menu opens, closes on Escape and outside click, and remains usable in read-only tabs', async t => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    const first = await context.newPage();
    await first.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await first.waitForFunction(() => window.canEditProject?.());

    await openProjectMenu(first);
    assert.equal(await first.locator('#project-menu').evaluate(el => el.open), true);
    await first.keyboard.press('Escape');
    assert.equal(await first.locator('#project-menu').evaluate(el => el.open), false);
    assert.equal(await first.evaluate(() => document.activeElement?.closest('#project-menu > summary') !== null), true);

    await openProjectMenu(first);
    await first.locator('#planner-canvas').click({ position: { x: 400, y: 400 } });
    assert.equal(await first.locator('#project-menu').evaluate(el => el.open), false);

    const second = await context.newPage();
    await second.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await second.waitForFunction(() => window.projectSession?.state === 'readonly');
    await openProjectMenu(second);
    assert.equal(await second.locator('#btn-save-project').isEnabled(), true);
    assert.equal(await second.locator('#btn-save-preset').isEnabled(), true);
    assert.equal(await second.locator('#btn-reset-project').isDisabled(), true);
    assert.equal(await second.locator('#btn-load-preset').isDisabled(), true);
});

test('inspector tabs switch contextually, follow PNG groups/Export CTA, and show bed warning dot', async t => {
    const page = await openApp(t);
    assert.equal(await page.locator('[data-inspector-panel="design"]').isVisible(), true);
    assert.equal(await page.locator('[data-inspector-panel="panels"]').isVisible(), false);
    assert.equal(await page.locator('[data-inspector-panel="frames"]').isVisible(), false);
    assert.equal(await page.locator('[data-inspector-panel="export"]').isVisible(), false);

    await page.locator('#btn-mode-groups').click();
    assert.equal(await page.locator('[data-inspector-panel="panels"]').isVisible(), true);
    assert.equal(await page.locator('[data-inspector-panel="design"]').isVisible(), false);

    await page.locator('#btn-mode-grid').click();
    assert.equal(await page.locator('[data-inspector-panel="design"]').isVisible(), true);

    await page.locator('#hex-size').fill('220');
    await page.locator('#hex-size').dispatchEvent('input');
    await page.waitForFunction(() => !document.getElementById('export-tab-warning-dot').hidden);
    assert.equal(await page.locator('#export-tab-warning-dot').isVisible(), true);

    await page.locator('.tab-btn[data-tab="tab-instructions"]').click();
    await page.locator('#btn-open-export').click();
    assert.equal(await page.locator('#app').getAttribute('data-active-tab'), 'tab-planner');
    assert.equal(await page.locator('[data-inspector-panel="export"]').isVisible(), true);
    assert.equal(await page.locator('#bed-warning-message').isVisible(), true);
});

test('collapsible sidebars resize canvas, persist across reload, and hide per active main tab', async t => {
    const page = await openApp(t);
    const widthBothOpen = await page.locator('#planner-canvas').evaluate(c => c.width);

    await page.locator('#btn-toggle-left-panel').click();
    await page.waitForFunction(w => document.querySelector('#planner-canvas').width > w, widthBothOpen);
    const widthLeftCollapsed = await page.locator('#planner-canvas').evaluate(c => c.width);
    assert.equal(await page.locator('.left-panel').isVisible(), false);

    await page.locator('#btn-toggle-right-panel').click();
    await page.waitForFunction(w => document.querySelector('#planner-canvas').width > w, widthLeftCollapsed);
    assert.equal(await page.locator('.right-panel').isVisible(), false);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#planner-canvas')?.width > 0);
    assert.equal(await page.locator('.left-panel').isVisible(), false);
    assert.equal(await page.locator('.right-panel').isVisible(), false);

    await page.locator('#btn-toggle-left-panel').click();
    await page.locator('#btn-toggle-right-panel').click();
    await page.waitForFunction(() => document.querySelector('.left-panel').offsetWidth > 0 && document.querySelector('.right-panel').offsetWidth > 0);

    await page.locator('.tab-btn[data-tab="tab-preview"]').click();
    assert.equal(await page.locator('.left-panel').isVisible(), false);
    assert.equal(await page.locator('.right-panel').isVisible(), true);

    await page.locator('.tab-btn[data-tab="tab-instructions"]').click();
    assert.equal(await page.locator('.left-panel').isVisible(), false);
    assert.equal(await page.locator('.right-panel').isVisible(), false);
});

test('mobile 390px viewport keeps zero horizontal overflow across all inspector tabs and project menu', async t => {
    const page = await openApp(t, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    const assertNoOverflow = async contextLabel => {
        const metrics = await page.evaluate(() => ({
            clientWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth
        }));
        assert.ok(metrics.scrollWidth <= metrics.clientWidth, `${contextLabel} overflowed: ${JSON.stringify(metrics)}`);
    };

    await assertNoOverflow('design');
    for (const tab of ['panels', 'frames', 'export', 'design']) {
        await openInspectorTab(page, tab);
        await assertNoOverflow(`inspector-${tab}`);
    }

    await openProjectMenu(page);
    const menuRect = await page.locator('.header-menu-dropdown').boundingBox();
    assert.ok(menuRect && menuRect.x >= 0 && menuRect.x + menuRect.width <= 390, `menu out of viewport: ${JSON.stringify(menuRect)}`);
    await assertNoOverflow('project-menu-open');
});
