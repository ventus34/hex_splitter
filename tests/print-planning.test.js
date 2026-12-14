import test from 'node:test';
import assert from 'node:assert/strict';
import GridManager from '../js/grid-manager.js';
import ImageProcessor, { getTileRaster, getTileSourceRect } from '../js/image-processor.js';
import FrameGenerator from '../js/frame-generator.js';
import { analyzePrint } from '../js/print-report.js';
import { bedRotation, framePlan, framePrintList } from '../js/print-geometry.js';
import { getPanelGeometry, getPanelRaster } from '../js/panel-export.js';
import { upsertPanelGroup } from '../js/panel-groups.js';
import { describeProposedGroup, fitWall, panelProposalState, proposePanels } from '../js/print-planning.js';
import { clearanceCoupon, clearanceReference, mountingAccessories, SAMPLE_CLEARANCES } from '../js/frame-accessories.js';
import { inwardDistance } from '../js/mesh.js';
import { frame3mfEntries, render3mfEntry } from '../js/frame-3mf.js';
import { bulkEdit, copyTiles, pasteTiles, autoPhotoAssignments } from '../js/grid-edits.js';
import { templatePages } from '../js/mount-template.js';
import { cellKey, toAxial } from '../js/grid-topology.js';

function makeProject(options = {}) {
    const grid = new GridManager();
    grid.seedGrid(options);
    const processor = new ImageProcessor();
    processor.activeImageId = 'photo';
    const source = { width: 4000, height: 3000 };
    processor.images.set('photo', { id: 'photo', ...source, imgElement: source });
    return { grid, processor };
}

const near = (a, b, delta = 0.06) => assert.ok(Math.abs(a - b) <= delta, `${a} vs ${b}`);
const keyOf = ({ q, r }) => cellKey(q, r);

test('print report uses source PPI, real frame dimensions and the panel gap', () => {
    const { grid, processor } = makeProject();
    const a = grid.getCell(0, 0), b = grid.getCell(0, 1);
    upsertPanelGroup(grid.panelExport, [a, b], grid);
    processor.recalculateSingleImageMapping(grid);
    let report = analyzePrint(grid, processor);
    assert.equal(a.exceedsBedSize || b.exceedsBedSize, false);
    assert.equal(report.panels[0].rotation, null);
    near(report.panels[0].bounds.width, 200);
    near(report.panels[0].bounds.height, 346.41);
    near(report.plan.tiles.width, 655.2);
    near(report.plan.tiles.height, 611.2);
    near(report.plan.wall.width, 660.2);
    near(report.plan.wall.height, 615.6);
    near(report.quality.get('0,0').native, 124.67);
    assert.equal(report.quality.get('0,0').level, 'poor');
    grid.setCellShape(a, { kind: 'half', side: 0 });
    report = analyzePrint(grid, processor);
    near(report.quality.get('0,0').native, 124.67);
    grid.updateConfig({ bedX: 380, bedY: 210, gap: 2 });
    grid.panelExport.gapMm = 1.5;
    report = analyzePrint(grid, processor);
    assert.equal(report.panels[0].rotation, 90);
    grid.updateConfig({ bedVerify: false, gap: 0 });
    report = analyzePrint(grid, processor);
    assert.equal(report.panels[0].rotation, undefined);
    assert.ok(report.issues.some(issue => issue.scope === 'frame' && issue.reason === 'export_invalid_frame'));
    assert.equal(report.issues.some(issue => issue.reason === 'print_bed_exceeded'), false);
});

test('deduplicated default frames retain the correct physical counts and names', () => {
    const { grid } = makeProject({ rows: 8, columns: 8 });
    const plan = framePlan(grid);
    assert.equal(plan.groups.length, 11);
    assert.equal(Math.max(...plan.groups.map(group => group.parts.length)), 36);
    assert.equal(plan.groups.reduce((sum, group) => sum + group.parts.length, 0), 64);
    assert.match(framePrintList(plan.groups), /Frame_\d+_x36\.stl,36,B2 /);
});

test('wall fitting preserves mm cuts, excludes invalid gaps and handles printer and wall margins', () => {
    const { grid } = makeProject({ columns: 3, rows: 2, orientation: 'pointy-top' });
    const a = grid.getCell(0, 0);
    grid.setCellShape(a, { kind: 'cuts', depths: [4, 0, 0, 0, 0, 0] });
    const neighbor = grid.getActiveNeighbors(a)[0];
    assert.ok(grid.setCornerSeam(a, neighbor.side, 8));
    const parameters = { width: 420, height: 310, margin: 20, gap: 3, bedMargin: 5 };
    const original = JSON.stringify(grid.getAllCells());
    const fit = fitWall(grid, parameters);
    assert.ok(fit.hexSize);
    assert.ok(fit.wall.width <= 380.000001 && fit.wall.height <= 270.000001);
    assert.equal(JSON.stringify(grid.getAllCells()), original);
    assert.equal(grid.cornerSeams[0].depthMm, 8);
    assert.ok(!fitWall(grid, { ...parameters, gap: 0 }).hexSize);
    assert.equal(fitWall(grid, { ...parameters, margin: 220 }).error, 'fit_wall_margin');
    assert.equal(fitWall(grid, { ...parameters, bedMargin: 130 }).error, 'fit_wall_impossible');
    const larger = grid.clone();
    assert.ok(larger.updateConfig({ hexSize: fit.hexSize + 0.1, gap: fit.gap }));
    const next = framePlan(larger).wall;
    assert.ok(next.width > 380 || next.height > 270);
});

for (const orientation of ['flat-top', 'pointy-top']) {
    test(`panel proposals cover irregular ${orientation} layouts, including islands and oversized pieces`, () => {
        const { grid } = makeProject({ columns: 3, rows: 3, orientation, stagger: 'right', frameEnable: false, gap: 9,
            hexSize: 45, bedX: 180, bedY: 120 });
        const corner = toAxial(2, 2, orientation);
        grid.setCellShape(grid.getCell(corner.q, corner.r), { kind: 'half', side: 3 });
        const island = toAxial(7, 7, orientation);
        grid.addCell(island.q, island.r);
        grid.panelExport.gapMm = 2;
        const kept = upsertPanelGroup(grid.panelExport, [grid.getCell(0, 0), grid.getActiveNeighbors(grid.getCell(0, 0))[0].cell], grid);
        const selected = grid.getActiveCells();
        const proposal = proposePanels(grid, selected, { margin: 4 });
        const members = [...proposal.reserved, ...proposal.groups.flatMap(group => group.cells.map(keyOf)), ...proposal.tooBig.map(keyOf)];
        assert.equal(new Set(members).size, members.length);
        assert.ok(!members.includes(keyOf(island)));
        assert.ok(proposal.groups.length);
        const state = panelProposalState(grid, proposal);
        assert.equal(state.groups[0].id, kept.id);
        assert.equal(grid.panelExport.groups.length, 1);
        for (const group of state.groups.slice(1)) {
            const geometry = getPanelGeometry(group, grid);
            assert.notEqual(bedRotation(geometry.bbox, 180, 120, 4), null);
        }
        assert.equal(bedRotation({ width: 114, height: 165 }, 180, 125, 4), 90);
        const lackOfSpace = proposePanels(grid, selected, { margin: 50, replace: true });
        assert.ok(lackOfSpace.tooBig.length);
    });
}

test('bulk edits are atomic, handles sparse assignments, and copy preserves complete groups across right stagger parity', () => {
    const { grid, processor } = makeProject({ rows: 2, columns: 2, stagger: 'right' });
    const a = grid.getCell(0, 0), b = grid.getActiveNeighbors(a)[0].cell;
    const seam = grid.getActiveNeighbors(a).find(({ cell }) => cell === b);
    grid.setCornerSeam(a, seam.side, 2.5);
    const group = upsertPanelGroup(grid.panelExport, [a, b], grid);
    a.groupId = b.groupId = 'shared';
    processor.recalculateGroupImageMapping(grid, [a, b], 'photo');
    a.locked = true;
    assert.equal(bulkEdit(grid, processor, [b], 'remove', { mode: 'span' }).error, 'edit_locked');
    assert.equal(bulkEdit(grid, processor, [a, b], 'omit', { mode: 'span' }).error, 'edit_locked');
    const clip = copyTiles(grid, [a, b], 'span');
    const duplicate = pasteTiles(grid, clip, { q: 5, r: 0 }, processor, 'span');
    assert.ok(duplicate.draft);
    assert.equal(duplicate.draft.cornerSeams.length, 2);
    assert.equal(duplicate.draft.panelExport.groups.length, 2);
    assert.notEqual(duplicate.draft.panelExport.groups[1].id, group.id);
    assert.notEqual(duplicate.draft.getCell(5, 0).groupId, 'shared');
    assert.equal(duplicate.draft.getCell(5, 0).locked, true);
    assert.deepEqual(duplicate.draft.getCell(5, 0).cropRegion, a.cropRegion);
    assert.equal(pasteTiles(grid, clip, a, processor, 'span').error, 'edit_copy_collision');
    assert.equal(pasteTiles(grid, clip, { q: 30, r: 0 }, processor, 'span').error, 'edit_copy_limit');
    const partial = copyTiles(grid, [a], 'span');
    assert.deepEqual(partial.warnings, ['edit_partial_seam', 'edit_partial_panel', 'edit_partial_span']);
    const partialResult = pasteTiles(grid, partial, { q: 5, r: 0 }, processor, 'span');
    assert.equal(partialResult.draft.cornerSeams.length, 1);
    assert.equal(partialResult.draft.getCell(5, 0).shape.kind, 'full');
    assert.equal(partialResult.draft.getCell(5, 0).groupId, null);
    const ids = processor.getAllImages();
    assert.equal(autoPhotoAssignments(ids, grid.getActiveCells(), false).unfilled, 1);
    assert.equal(autoPhotoAssignments([...ids, ...ids, ...ids], [b], true).extra, 2);
});

test('panel grouping respects raster limits and partitions the maximum 625 positions', () => {
    const { grid } = makeProject({ columns: 25, rows: 25, hexSize: 28, frameEnable: false, dpi: 1200, bedX: 1000, bedY: 1000 });
    const selected = grid.getActiveCells();
    const proposal = proposePanels(grid, selected, { margin: 5 });
    const state = panelProposalState(grid, proposal);
    const members = state.groups.flatMap(group => group.cells.map(keyOf));
    const printLimit = Math.floor(64 * 1024 * 1024);
    assert.ok(state.groups.length > 10, 'raster limits reserve several panels even with a large bed');
    assert.equal(new Set(members).size, members.length);
    assert.ok(selected.length - members.length < 25, 'most tiles are grouped');
    for (const group of state.groups) {
        const geometry = getPanelGeometry(group, grid);
        const raster = getPanelRaster(geometry, grid);
        assert.ok(raster.width * raster.height <= printLimit);
        assert.notEqual(bedRotation(geometry.bbox, 1000, 1000, 5), null);
    }
});

function checkMesh(mesh) {
    assert.ok(mesh);
    const { triangles, vertices } = mesh.indexed();
    const directed = new Map();
    let volume = 0;
    for (const [a, b, c] of triangles) {
        for (const [p, q] of [[a, b], [b, c], [c, a]]) {
            const key = `${p}/${q}`;
            directed.set(key, (directed.get(key) ?? 0) + 1);
        }
        const [p, q, r] = [a, b, c].map(i => vertices[i]);
        const u = q.map((value, i) => value - p[i]), v = r.map((value, i) => value - p[i]);
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        assert.ok(Math.hypot(...n) > 1e-8, 'triangle has positive area');
        volume += p.reduce((sum, value, i) => sum + value * n[i], 0) / 6;
    }
    for (const [key, count] of directed) {
        assert.equal(count, 1, `duplicate oriented edge ${key}`);
        assert.equal(directed.get(key.split('/').reverse().join('/')), 1, `unsealed edge ${key}`);
    }
    assert.ok(volume > 0, 'model has outward winding and positive volume');
}

test('mounting features, rounded holes, engraving, samples, bridges and spacers produce watertight meshes', () => {
    for (const orientation of ['flat-top', 'pointy-top']) {
        const { grid } = makeProject({ columns: 3, rows: 2, orientation, frameType: 'backing', frameSleeveBase: 4,
            frameFeatures: { magnetDiameter: 8, magnetDepth: 2, mountDiameter: 4, wireDiameter: 5, engrave: true } });
        const cell = grid.getCell(0, 0);
        assert.ok(grid.setCellShape(cell, { kind: 'half', side: 2 }));
        const split = grid.getActiveCells().at(-1);
        assert.ok(grid.setCellShape(split, { kind: 'split', axis: 0, positionMm: 85, trimMm: 2 }));
        for (const type of ['backing', 'sleeve', 'outline']) {
            grid.updateConfig({ frameType: type });
            for (const { frame } of framePlan(grid).parts) checkMesh(FrameGenerator.buildMesh(frame));
        }
        grid.updateConfig({ frameType: 'backing' });
        const mounted = mountingAccessories(grid);
        assert.ok(mounted.bridges.length > 0);
        for (const joint of mounted.bridges) checkMesh(joint.mesh);
        checkMesh(mounted.spacer);
        for (const clearance of SAMPLE_CLEARANCES) checkMesh(clearanceCoupon(cell, grid, clearance));
        const invalid = FrameGenerator.describe(cell, grid, {
            type: 'sleeve', width: 2, clearance: 0.2, height: 10, base: 1.2, magnetDiameter: 8, magnetDepth: 2
        });
        assert.equal(invalid.error, 'frame_magnet_depth');
    }
});

test('3MF reuses geometries, records assembly positions and preserves STL dimensions', async () => {
    const { grid } = makeProject({ columns: 4, rows: 4 });
    const plan = framePlan(grid);
    const entries = await Promise.all(frame3mfEntries(plan).map(entry => render3mfEntry(entry)));
    assert.deepEqual(entries.map(entry => entry.name), ['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']);
    const xml = await entries[2].blob.text();
    assert.match(xml, /unit="millimeter"/);
    assert.equal([...xml.matchAll(/<object /g)].length, plan.groups.length);
    assert.equal([...xml.matchAll(/<item /g)].length, plan.parts.length);
    const vertex = [...xml.matchAll(/<vertex x="([^"]*)" y="([^"]*)" z="([^"]*)"\/>/g)].slice(0,
        FrameGenerator.buildMesh(plan.groups[0].frame).indexed().vertices.length);
    const xs = vertex.map(match => Number(match[1]));
    near(Math.max(...xs) - Math.min(...xs), plan.groups[0].frame.bounds.width, 1e-6);
    assert.match(xml, /partnumber="A1" transform="1 0 0 0 1 0 0 0 1 [\d.]+ [\d.]+ 0"/);
});

test('montage page extents cover the wall with a 10 mm overlap in both formats', () => {
    const plan = framePlan(makeProject().grid);
    for (const paper of ['a4', 'a3']) {
        const layout = templatePages(plan.wall, paper);
        assert.equal(layout.width - layout.dx, 10);
        assert.equal(layout.height - layout.dy, 10);
        assert.ok(layout.x + (layout.columns - 1) * layout.dx + layout.width > plan.wall.maxX);
        assert.ok(layout.y + (layout.rows - 1) * layout.dy + layout.height > plan.wall.maxY);
    }
});

test('locked wall crop survives expansion, and the print report catches a saved out-of-source crop', () => {
    const { grid, processor } = makeProject({ rows: 1, columns: 1, hexSize: 40 });
    const first = grid.getCell(0, 0);
    processor.recalculateSingleImageMapping(grid);
    const lockedCrop = { ...first.cropRegion };
    first.locked = true;
    grid.addCell(0, 1);
    processor.recalculateSingleImageMapping(grid);
    const added = grid.getCell(0, 1);
    assert.deepEqual(first.cropRegion, lockedCrop);
    const source = getTileSourceRect(added, grid.config, getTileRaster(added, grid.config));
    assert.ok(source.y >= 0 && source.y + source.h <= 3000 + 1e-6);
    added.cropRegion.y = 3100;
    assert.ok(analyzePrint(grid, processor).issues.some(issue =>
        issue.label === added.label && issue.reason === 'print_crop_outside_source'));
});

test('wall fitting finds the largest viable size when smaller splits erase a whole panel', () => {
    const { grid } = makeProject({ rows: 2, columns: 1, hexSize: 80, frameEnable: false, bedX: 300, bedY: 300 });
    const cells = grid.getActiveCells();
    for (const cell of cells) {
        assert.ok(grid.setCellShape(cell, { kind: 'split', axis: 1, positionMm: 125, trimMm: 0 }));
    }
    upsertPanelGroup(grid.panelExport, cells, grid);
    const fit = fitWall(grid, { width: 500, height: 500, margin: 0, gap: 2 });
    assert.equal(fit.hexSize, 86.6);
});

test('auto groups keep omitted artwork out of both generated and hand-edited proposals', () => {
    const { grid } = makeProject({ rows: 3, columns: 1, hexSize: 40 });
    const cells = grid.getActiveCells();
    const omitted = cells[0];
    omitted.skipArtwork = true;
    const proposal = proposePanels(grid, cells);
    assert.deepEqual(proposal.omitted, [omitted]);
    assert.deepEqual(proposal.groups.flatMap(group => group.cells).map(keyOf).sort(), cells.slice(1).map(keyOf).sort());
    assert.equal(describeProposedGroup(grid, cells, 0).error, 'auto_panel_omitted');
    assert.throws(() => panelProposalState(grid, { ...proposal, groups: [{ cells }] }), /omitted artwork/);
});

test('partially copied span still follows rotations and zoom of its photo', () => {
    const { grid, processor } = makeProject({ rows: 2, columns: 1 });
    const image = processor.getImage('photo');
    Object.assign(image, { width: 4000, height: 1000 });
    const [a, b] = grid.getActiveCells();
    a.groupId = b.groupId = 'span';
    processor.recalculateGroupImageMapping(grid, [a, b], image.id);
    const { draft } = pasteTiles(grid, copyTiles(grid, [a], 'span'), { q: 2, r: 0 }, processor, 'span');
    const copied = draft.getCell(2, 0);
    assert.equal(copied.groupId, null);
    assert.deepEqual(copied.cropRegion, a.cropRegion);
    image.rotatedCanvas = { width: 1000, height: 4000 };
    image.zoom = 2;
    processor.recalculateSpanImageMapping(draft, image.id, image.zoom);
    assert.equal(copied.cropRegion.w, 500);
    assert.ok(copied.cropRegion.x + copied.cropRegion.w <= 1000);
});

test('backing export rejects the self-intersecting outline of a near-center split', () => {
    const { grid } = makeProject({ rows: 3, columns: 3, gap: 10, frameWidth: 2, frameType: 'backing' });
    assert.ok(grid.setCellShape(grid.getCell(0, 0), { kind: 'split', axis: 0, positionMm: 86, trimMm: 0 }));
    const plan = framePlan(grid);
    const { frame, part } = plan.parts.find(({ part }) => part.label === 'A1_2');
    assert.equal(frame.error, 'export_invalid_frame');
    assert.equal(FrameGenerator.buildMesh(frame), null);
    assert.equal(FrameGenerator.generateFrameSTL(part, grid, 'backing', 2, 0.2, 10), '');
    assert.ok(!plan.groups.some(group => group.parts.includes(part)));
});

test('each corner socket has the measured clearance against the same watertight reference', () => {
    const { grid } = makeProject({ rows: 1, columns: 1 });
    const cell = grid.getCell(0, 0);
    const reference = clearanceReference(cell, grid);
    checkMesh(reference);
    const triangle = reference.triangles.find(face => face.every(point => point.z === 5));
    let outer;
    for (const clearance of SAMPLE_CLEARANCES) {
        const sample = clearanceCoupon(cell, grid, clearance);
        checkMesh(sample);
        const base = sample.indexed().vertices.filter(([, , z]) => z === 0);
        const inner = [], envelope = [];
        for (const [x, y] of base) {
            const distance = -inwardDistance(triangle, { x, y });
            if (distance < 1) inner.push(distance);
            else envelope.push([x, y]);
        }
        envelope.sort();
        if (outer) assert.deepEqual(envelope, outer);
        outer = envelope;
        assert.equal(inner.length, 3);
        for (const distance of inner) near(distance, clearance * Math.sqrt(3) / 2, 2e-6);
    }
});
