import { loadImageBlob } from './image-processor.js';
import {
    PROJECT_LIMITS, PROJECT_SCHEMA_VERSION, inferImageMimeType, normalizeProjectImageBlob,
    validateProjectArchiveMetadata, validateProjectLayout
} from './project-validation.js';

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

/** Immutable source Blobs are streamed unchanged; only the manifest is encoded. */
export async function createProjectArchiveEntries(images, layout, { signal } = {}) {
    const entries = [];
    const imagesMeta = [];
    for (const image of images) {
        signal?.throwIfAborted();
        if (!(image.blob instanceof Blob)) throw new Error('Brakuje danych obrazu projektu.');
        const mimeType = await inferImageMimeType(image.blob, image.name);
        if (!mimeType) throw new Error(`Nie można określić typu obrazu ${image.name || image.id}.`);
        const filename = `images/${image.id}`;
        imagesMeta.push({
            id: image.id, name: image.name, mimeType,
            width: image.width, height: image.height,
            rotation: image.rotation ?? 0, zoom: image.zoom ?? 1, filename
        });
        entries.push({ name: filename, label: filename, blob: image.blob });
    }
    signal?.throwIfAborted();
    const projectData = {
        schemaVersion: PROJECT_SCHEMA_VERSION,
        layout: validateProjectLayout(structuredClone(layout)),
        images: imagesMeta
    };
    const manifest = new Blob([JSON.stringify(projectData, null, 2)], { type: 'application/json' });
    if (manifest.size > MAX_MANIFEST_BYTES) throw new Error('Opis projektu jest zbyt duży.');
    entries.unshift({ name: 'project.json', label: 'project.json', blob: manifest });

    // Reuse the import validator through its archive metadata interface. No ZIP
    // contents are buffered here, and invalid local records cannot produce a
    // metadata which our importer would refuse to accept.
    const files = Object.fromEntries(entries.map(entry => [entry.name, {
        dir: false, _data: { uncompressedSize: entry.blob.size }
    }]));
    const metadata = { files, file: name => files[name] };
    const encoder = new TextEncoder();
    const zipBytes = 22 + entries.reduce((sum, entry) =>
        sum + entry.blob.size + 92 + 2 * encoder.encode(entry.name).byteLength, 0);
    validateProjectArchiveMetadata(projectData, metadata, zipBytes);
    if (zipBytes > PROJECT_LIMITS.maxArchiveBytes) throw new Error('Plik projektu jest zbyt duży.');
    return entries;
}

export async function readProjectArchive(file) {
    if (!file || file.size > PROJECT_LIMITS.maxArchiveBytes) throw new Error('Plik projektu jest zbyt duży.');
    const zip = await JSZip.loadAsync(file);
    const manifest = zip.file('project.json');
    if (!manifest) throw new Error('Brakuje project.json.');
    const manifestSize = manifest._data?.uncompressedSize;
    if (!Number.isFinite(manifestSize) || manifestSize > MAX_MANIFEST_BYTES) {
        throw new Error('Opis projektu jest zbyt duży lub nieznany.');
    }

    const project = JSON.parse(await manifest.async('text'));
    const entries = validateProjectArchiveMetadata(project, zip, file.size);
    const images = [];
    for (const { meta, entry } of entries) {
        const name = meta.name || meta.id;
        const blob = await normalizeProjectImageBlob(await entry.async('blob'), meta.mimeType, meta.name);
        if (blob.size === 0 || blob.size > PROJECT_LIMITS.maxImageBytes) {
            throw new Error(`Plik obrazu ${name} ma niepoprawny rozmiar.`);
        }
        const { src, width, height } = await loadImageBlob(blob, name);
        URL.revokeObjectURL(src);
        if (width !== meta.width || height !== meta.height) {
            throw new Error(`Wymiary obrazu ${name} nie zgadzają się z opisem projektu.`);
        }
        images.push({
            id: meta.id, name: meta.name, blob, width, height,
            rotation: meta.rotation ?? 0, zoom: meta.zoom ?? 1
        });
    }
    return { images, layout: project.layout };
}
