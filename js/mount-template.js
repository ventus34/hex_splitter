import HexMath from './hex-math.js';
import { framePlan } from './print-geometry.js';
import { i18n } from './i18n.js';

const PAPERS = { a4: [210, 297], a3: [297, 420] };
const PAPER_MARGIN = 10;
const FOOTER = 15;
const OVERLAP = 10;
const PADDING = 5;

export function templatePages(bounds, paper = 'a4') {
    const [pageWidth, pageHeight] = PAPERS[paper] ?? PAPERS.a4;
    const width = pageWidth - 2 * PAPER_MARGIN, height = pageHeight - 2 * PAPER_MARGIN - FOOTER;
    const dx = width - OVERLAP, dy = height - OVERLAP;
    const columns = Math.max(1, Math.ceil((bounds.width + 2 * PADDING - OVERLAP) / dx));
    const rows = Math.max(1, Math.ceil((bounds.height + 2 * PADDING - OVERLAP) / dy));
    return { paper, pageWidth, pageHeight, width, height, columns, rows, dx, dy,
        x: bounds.minX - PADDING, y: bounds.minY - PADDING, count: columns * rows };
}

function svg(tag, attrs, content) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    if (content !== undefined) element.textContent = content;
    return element;
}

const line = (x1, y1, x2, y2, attrs = {}) => svg('line', { x1, y1, x2, y2, ...attrs });

function cross(x, y) {
    return svg('path', { d: `M ${x - 3} ${y} h 6 M ${x} ${y - 3} v 6`, stroke: '#111', 'stroke-width': 0.3 });
}

function onPage(bounds, page) {
    return bounds.maxX >= page.x && bounds.minX <= page.x + page.w &&
        bounds.maxY >= page.y && bounds.minY <= page.y + page.h;
}

export function drawTemplatePage(layout, plan, index) {
    const { width, height, dx, dy, columns, rows } = layout;
    const col = index % columns, row = Math.floor(index / columns);
    const page = { x: layout.x + col * dx, y: layout.y + row * dy, w: width, h: height };
    const sheet = svg('svg', { width: `${width}mm`, height: `${height + FOOTER}mm`, viewBox: `0 0 ${width} ${height + FOOTER}`,
        role: 'img', 'aria-label': i18n.t('template_page', { column: col + 1, row: row + 1, count: layout.count }) });
    const content = svg('svg', { width, height, viewBox: `${page.x} ${page.y} ${width} ${height}`, overflow: 'hidden' });
    for (const item of plan.parts) {
        const outer = item.frame?.outerVerticesMm ?? [];
        if (!onPage(HexMath.getPolygonBounds(outer.length ? outer : item.polygon), page)) continue;
        const paths = [{ vertices: item.polygon, dash: 'none' }, { vertices: outer, dash: '2 1' }];
        for (const { vertices, dash } of paths) {
            if (!vertices.length) continue;
            content.append(svg('polygon', { points: vertices.map(({ x, y }) => `${x},${y}`).join(' '),
                fill: 'none', stroke: '#111', 'stroke-width': 0.25, 'stroke-dasharray': dash }));
        }
        const center = item.polygon.reduce((a, b) => ({
            x: a.x + b.x / item.polygon.length, y: a.y + b.y / item.polygon.length
        }), { x: 0, y: 0 });
        content.append(cross(center.x, center.y));
        content.append(svg('text', { x: center.x, y: center.y - 4.5, 'font-size': 3, 'text-anchor': 'middle' }, item.part.label));
    }
    const originX = plan.wall.minX, originY = plan.wall.minY;
    const axis = { stroke: '#555', 'stroke-width': 0.22, 'stroke-dasharray': '1 1' };
    content.append(line(originX, page.y, originX, page.y + height, axis),
        line(page.x, originY, page.x + width, originY, axis));
    sheet.append(content);

    // Both sheets bordering an overlap use the same positions on the wall.
    for (const edge of [col > 0 ? OVERLAP / 2 : null, col < columns - 1 ? width - OVERLAP / 2 : null]) {
        if (edge === null) continue;
        for (const y of [20, height - 20]) sheet.append(cross(edge, y));
    }
    for (const edge of [row > 0 ? OVERLAP / 2 : null, row < rows - 1 ? height - OVERLAP / 2 : null]) {
        if (edge === null) continue;
        for (const x of [20, width - 20]) sheet.append(cross(x, edge));
    }
    const label = i18n.t('template_page', { column: col + 1, row: row + 1, count: layout.count });
    sheet.append(svg('text', { x: 0, y: height + 4, 'font-size': 3.2 },
        `${label} · X ${col * dx} mm · Y ${row * dy} mm`));
    const rulerY = height + 9;
    const stroke = { stroke: '#111', 'stroke-width': 0.3 };
    sheet.append(line(0, rulerY, 100, rulerY, { ...stroke, 'data-mm': 100 }),
        line(0, rulerY - 2, 0, rulerY + 2, stroke), line(100, rulerY - 2, 100, rulerY + 2, stroke));
    sheet.append(svg('text', { x: 50, y: height + 14, 'text-anchor': 'middle', 'font-size': 3 }, '100 mm'),
        svg('text', { x: 104, y: height + 10, 'font-size': 2.8 }, i18n.t('template_scale')));
    return sheet;
}

export default class MountTemplate {
    constructor(grid) {
        this.grid = grid;
        this.dialog = document.getElementById('mount-template-dialog');
        this.root = document.getElementById('mount-template-print');
        this.preview = document.getElementById('mount-template-preview');
        this.paper = document.getElementById('mount-template-paper');
        this.first = document.getElementById('mount-template-first');
        this.last = document.getElementById('mount-template-last');
        document.getElementById('btn-mount-template').addEventListener('click', () => {
            const plan = framePlan(grid);
            if (!plan.parts.length) { alert(i18n.t('no_active_hexes')); return; }
            this.dialog.showModal();
            this.refresh(true);
        });
        this.paper.addEventListener('change', () => this.refresh(true));
        this.first.addEventListener('input', () => this.refresh());
        this.dialog.querySelector('[data-close]').addEventListener('click', () => this.dialog.close());
        document.getElementById('btn-mount-template-print').addEventListener('click', () => this.print());
        window.addEventListener('afterprint', () => this.clear());
    }

    refresh(resetRange = false) {
        const plan = framePlan(this.grid);
        const layout = templatePages(plan.wall, this.paper.value);
        document.getElementById('mount-template-range').hidden = layout.count < 2;
        this.first.max = this.last.max = String(layout.count);
        if (resetRange) {
            this.first.value = '1';
            this.last.value = String(layout.count > 200 ? 50 : layout.count);
        }
        document.getElementById('mount-template-status').textContent =
            i18n.t('template_sheets', { count: layout.count, paper: layout.paper.toUpperCase() });
        this.preview.replaceChildren(drawTemplatePage(layout, plan, this.printRange(layout)[0]));
    }

    printRange(layout) {
        const start = Math.max(1, Math.min(layout.count, Math.round(this.first.valueAsNumber || 1)));
        const end = Math.max(start, Math.min(layout.count, Math.round(this.last.valueAsNumber || layout.count)));
        return [start - 1, end];
    }

    print() {
        const plan = framePlan(this.grid);
        const layout = templatePages(plan.wall, this.paper.value);
        if (!plan.parts.length) return;
        const pages = document.createDocumentFragment();
        const [start, end] = this.printRange(layout);
        for (let index = start; index < end; index++) {
            const page = document.createElement('section');
            page.className = 'mount-template-page';
            page.append(drawTemplatePage(layout, plan, index));
            pages.append(page);
        }
        this.root.dataset.paper = layout.paper;
        this.root.replaceChildren(pages);
        document.body.classList.add('printing-template');
        this.dialog.close();
        window.print();
    }

    clear() {
        document.body.classList.remove('printing-template');
        this.root.replaceChildren();
    }
}
