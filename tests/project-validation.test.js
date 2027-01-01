import assert from 'node:assert/strict';
import {
    parseBoundedNumber,
    inferImageMimeType,
    normalizeProjectImageBlob,
    validateProjectArchiveMetadata,
    validateProjectLayout
} from '../js/project-validation.js';

const projectLayout = () => ({
    grid: { columns: 2, rows: 1, hexSize: 100, gap: 0, orientation: 'flat-top', stagger: 'left' },
    imageMode: 'multi',
    activeImageId: 'img_a',
    cells: [{ q: 0, r: 0, enabled: true, imageId: 'img_a', cropRegion: { x: 0, y: 0, w: 100, h: 100 } }]
});

function makeZip(entries) {
    const files = Object.fromEntries(Object.entries(entries).map(([name, size]) => [name, {
        name,
        dir: false,
        _data: { uncompressedSize: size }
    }]));
    return { files, file: name => files[name] || null };
}

function makeLegacyProject() {
    const image = {
        id: 'img_a', name: 'sample.png', width: 100, height: 100,
        filename: 'images/img_a'
    };
    return {
        project: { layout: projectLayout(), images: [image] },
        zip: makeZip({ 'project.json': 2048, 'images/img_a': 512 })
    };
}

assert.equal(parseBoundedNumber('0', 2, 0, 50), 0);
assert.equal(parseBoundedNumber('', 2, 0, 50), 2);
assert.equal(parseBoundedNumber(null, 2, 0, 50), 2);
assert.equal(parseBoundedNumber('100', 2, 0, 25), 25);
assert.equal(parseBoundedNumber('invalid', 2, 0, 25), 2);
assert.equal(await inferImageMimeType(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>']), 'unnamed'), 'image/svg+xml');
assert.equal((await normalizeProjectImageBlob(new Blob(['<svg/>']), undefined, 'drawing.svg')).type, 'image/svg+xml');

const legacy = makeLegacyProject();
assert.equal(validateProjectArchiveMetadata(legacy.project, legacy.zip).length, 1,
    'legacy projects without schemaVersion remain supported');
assert.equal(validateProjectLayout(legacy.project.layout).grid.gap, 0,
    'zero-valued gap remains valid');

const missingAsset = makeLegacyProject();
missingAsset.zip = makeZip({ 'project.json': 2048 });
assert.throws(() => validateProjectArchiveMetadata(missingAsset.project, missingAsset.zip), /Brakuje pliku obrazu/);

const badGrid = makeLegacyProject();
badGrid.project.layout.grid.columns = 26;
assert.throws(() => validateProjectArchiveMetadata(badGrid.project, badGrid.zip), /columns/);

const pathTraversal = makeLegacyProject();
pathTraversal.zip.files['../secret'] = { name: '../secret', dir: false, _data: { uncompressedSize: 10 } };
assert.throws(() => validateProjectArchiveMetadata(pathTraversal.project, pathTraversal.zip), /niebezpieczną ścieżkę/);

const reservedLayoutId = makeLegacyProject();
reservedLayoutId.project.images[0].id = '__hexsplitter_project_layout__';
reservedLayoutId.project.layout.activeImageId = '__hexsplitter_project_layout__';
reservedLayoutId.project.layout.cells[0].imageId = '__hexsplitter_project_layout__';
assert.throws(() => validateProjectArchiveMetadata(reservedLayoutId.project, reservedLayoutId.zip), /Identyfikator obrazu/);

const oversizedEntry = makeLegacyProject();
oversizedEntry.zip.files['images/img_a']._data.uncompressedSize = 60 * 1024 * 1024;
assert.throws(() => validateProjectArchiveMetadata(oversizedEntry.project, oversizedEntry.zip), /zbyt duży/);

const mmCutsLayout = {
    grid: { topology: 'explicit', columns: 1, rows: 1, hexSize: 100, gap: 2, orientation: 'flat-top', stagger: 'left' },
    cells: [{ q: 0, r: 0, shape: { kind: 'cuts', depths: [12.75, 0, 0, 33.5, 0, 0] } }]
};
assert.deepEqual(validateProjectLayout(structuredClone(mmCutsLayout)).cells[0].shape,
    { kind: 'cuts', depths: [12.75, 0, 0, 33.5, 0, 0] });

for (const badShape of [
    { kind: 'cuts', depths: [-0.5, 0, 0, 0, 0, 0] },
    { kind: 'cuts', depths: [200, 0, 0, 0, 0, 0] },
    { kind: 'cuts', depths: [0, 0, 0, 0, 0, 0] },
    { kind: 'half', side: 6 }
]) {
    const invalid = structuredClone(mmCutsLayout);
    invalid.cells[0].shape = badShape;
    assert.throws(() => validateProjectLayout(invalid), /głębokość|bok|cały heks/);
}

const schema3Archive = {
    schemaVersion: 3,
    images: [],
    layout: {
        grid: { topology: 'explicit', columns: 2, rows: 1, hexSize: 100, gap: 2, orientation: 'flat-top', stagger: 'left' },
        cells: [
            { q: 0, r: 0, shape: { kind: 'cuts', depths: [50, 0, 0, 0, 0, 0] } },
            { q: 1, r: 0, shape: { kind: 'cuts', depths: [25, 0, 0, 10, 0, 0] } }
        ]
    }
};
validateProjectArchiveMetadata(schema3Archive, makeZip({ 'project.json': 1024 }));
assert.deepEqual(schema3Archive.layout.cells[0].shape, { kind: 'half', side: 0 });
assert.deepEqual(schema3Archive.layout.cells[1].shape, { kind: 'cuts', depths: [43.301, 0, 0, 17.321, 0, 0] });

const largeSet = {
    schemaVersion: 4,
    images: Array.from({ length: 4 }, (_, i) => ({
        id: `img_${i}`, name: `large_${i}.png`, width: 7000, height: 7000,
        filename: `images/img_${i}`
    })),
    layout: {
        grid: { topology: 'explicit', columns: 2, rows: 2, hexSize: 100, gap: 2, orientation: 'flat-top', stagger: 'left' },
        cells: [{ q: 0, r: 0, shape: { kind: 'full' }, imageId: 'img_0' }]
    }
};
validateProjectArchiveMetadata(largeSet, makeZip({
    'project.json': 1024,
    'images/img_0': 1024,
    'images/img_1': 1024,
    'images/img_2': 1024,
    'images/img_3': 1024
}));

const oversizedSet = {
    schemaVersion: 4,
    images: Array.from({ length: 21 }, (_, i) => ({
        id: `img_${i}`, name: `large_${i}.png`, width: 7000, height: 7000,
        filename: `images/img_${i}`
    })),
    layout: {
        grid: { topology: 'explicit', columns: 1, rows: 1, hexSize: 100, gap: 2, orientation: 'flat-top', stagger: 'left' },
        cells: [{ q: 0, r: 0, shape: { kind: 'full' } }]
    }
};
assert.throws(() => validateProjectArchiveMetadata(oversizedSet, makeZip({
    'project.json': 1024,
    ...Object.fromEntries(oversizedSet.images.map(img => [img.filename, 1024]))
})), /Łączna rozdzielczość/);

console.log('Project validation tests passed.');
