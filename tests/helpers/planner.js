export async function plannerCellPosition(page, label = 'A1') {
    return page.evaluate(async code => {
        const { default: HexMath } = await import('/js/hex-math.js');
        const { gridManager: grid, planner } = window;
        const cell = grid.getActiveCells().find(item => item.label === code);
        const { minX, minY, width, height } = HexMath.getPolygonBounds(grid.getCellVertices(cell));
        return planner.worldToScreen(minX + width / 2, minY + height / 2);
    }, label);
}

export async function openPhotoTools(page, label) {
    await page.waitForFunction(() => window.canEditProject?.() && document.querySelector('#planner-canvas').width > 0);
    const position = await plannerCellPosition(page, label);
    await page.locator('#planner-canvas').click({ position });
    await page.locator('#planner-photo-tools').waitFor({ state: 'visible' });
}

export async function setPhotoValue(page, field, value) {
    const input = page.locator(`#planner-photo-${field}`);
    await input.fill(String(value));
    await input.press('Enter');
}

export async function openProjectMenu(page) {
    const menu = page.locator('#project-menu');
    if (!(await menu.evaluate(node => node.open))) {
        await menu.locator('> summary').click();
    }
}

export async function openInspectorTab(page, tab) {
    await page.locator(`[data-inspector-tab="${tab}"]`).click();
}
