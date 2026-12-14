import { getTileRaster, getTileRasterError, tileCropMissesSource } from './image-processor.js';
import FrameGenerator from './frame-generator.js';
import { expandCellParts } from './corner-seams.js';
import { openArchiveOutput } from './archive-output.js';
import ZipWriter from './zip-writer.js';
import { i18n } from './i18n.js';
import { PROJECT_LIMITS } from './project-validation.js';
import { validatePanelExport, resolveGroupCells } from './panel-groups.js';
import { getPanelGeometry, getPanelRaster, panelFilename, renderPanelCanvas } from './panel-export.js';
import { frameGroupFilename, framePlan, framePrintList } from './print-geometry.js';
import { frame3mfEntries, render3mfEntry } from './frame-3mf.js';

const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
const MAX_SOURCE_PIXELS = PROJECT_LIMITS.maxTotalImagePixels;
const yieldToUI = () => new Promise(resolve => setTimeout(resolve, 0));

function abortError(reason) {
    if (reason instanceof Error && reason.name === 'AbortError') return reason;
    const error = new Error('The export was cancelled.');
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw abortError(signal.reason);
}

function isArchiveLimitError(error) {
    return error instanceof RangeError && /(Archive size limit exceeded|ZIP archive exceeds|ZIP32|ZIP entry names must fit)/.test(error.message);
}

function waitWithSignal(promise, signal) {
    const pending = Promise.resolve(promise);
    if (!signal) return pending;
    if (signal.aborted) return Promise.reject(abortError(signal.reason));
    return new Promise((resolve, reject) => {
        const onAbort = () => { cleanup(); reject(abortError(signal.reason)); };
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
        pending.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
}

async function copyImageForSnapshot(source, width, height) {
    if (typeof createImageBitmap === 'function') {
        try {
            return await createImageBitmap(source);
        } catch {
            // Some sources (such as SVG HTMLImageElements) may not support createImageBitmap directly.
        }
    }
    const canvas = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(width, height)
        : typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (!canvas) throw new Error('Image snapshots are not supported in this browser.');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image snapshots are not supported in this browser.');
    context.drawImage(source, 0, 0, width, height);
    return canvas;
}

function releaseSnapshotImage(image) {
    if (!image) return;
    if (typeof image.close === 'function') {
        try { image.close(); } catch { /* Transferred ImageBitmaps are detached on the main thread. */ }
    } else {
        // Canvas snapshots have no close() method, but releasing their backing store is explicit.
        try { image.width = 0; image.height = 0; } catch { /* Ignore non-canvas image sources. */ }
    }
}

class ExportManager {
    constructor(gridManager, imageProcessor) {
        this.gridManager = gridManager;
        this.imageProcessor = imageProcessor;
        this.busy = false;
        this.activeJob = null;
    }

    showProgress(show, text = '', pct = 0) {
        const wrapper = document.getElementById('export-progress-wrapper');
        const fill = document.getElementById('export-progress-fill');
        const txtEl = document.getElementById('export-progress-text');
        const cancelButton = document.getElementById('btn-cancel-export');
        wrapper?.classList.toggle('hidden', !show);
        cancelButton?.classList.toggle('hidden', !show);
        if (cancelButton) cancelButton.disabled = !show || Boolean(this.activeJob?.committing || this.activeJob?.cancelled);
        if (fill) fill.style.width = `${pct}%`;
        if (txtEl) txtEl.textContent = `${text} (${Math.round(pct)}%)`;
    }

    cancel() {
        const job = this.activeJob;
        if (!job || job.cancelled || job.committing) return false;
        job.cancelled = true;
        const error = abortError();
        job.controller.abort(error);
        // Keep the job busy until the writer and destination have finished aborting.
        void job.abortOutput?.(error)?.catch(() => {});
        this.showProgress(true, i18n.t('export_cancelling'));
        alert(i18n.t('export_cancelled'));
        return true;
    }

    async createSnapshot(withImages, signal, { selectCells } = {}) {
        throwIfAborted(signal);
        const grid = Object.assign(Object.create(Object.getPrototypeOf(this.gridManager)), this.gridManager, {
            config: structuredClone(this.gridManager.config),
            panelExport: structuredClone(this.gridManager.panelExport),
            cornerSeams: structuredClone(this.gridManager.cornerSeams ?? []),
            cells: new Map(this.gridManager.getAllCells().map(cell => [`${cell.q},${cell.r}`, structuredClone(cell)]))
        });
        grid.invalidateGeometry();
        const images = new Map();
        const deferredSources = new Map();
        const processor = Object.assign(Object.create(Object.getPrototypeOf(this.imageProcessor)), this.imageProcessor, { images });
        const sources = [];
        let sourcePixels = 0;
        if (withImages) {
            const sourceCells = selectCells ? selectCells(grid) : grid.getActiveCells();
            for (const id of new Set(sourceCells.map(cell => cell.imageId).filter(Boolean))) {
                const image = this.imageProcessor.getImage(id);
                if (!image) throw new Error(i18n.t('export_missing_image'));
                const source = this.imageProcessor.getRotatedCanvasOrImage(image);
                if (!source) throw new Error(i18n.t('export_missing_image'));
                const width = source.naturalWidth || source.width || image.width;
                const height = source.naturalHeight || source.height || image.height;
                if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
                    throw new Error(i18n.t('export_missing_image'));
                }
                const pixels = width * height;
                if (!Number.isFinite(pixels) || pixels > MAX_SOURCE_PIXELS) throw new Error(i18n.t('export_too_large'));
                sourcePixels += pixels;
                const metadata = { ...image, imgElement: null, rotatedCanvas: null, rotation: 0, width, height };
                sources.push({ id, metadata, source, width, height });
            }
        }
        const imageIds = new Set(sources.map(({ id }) => id));
        let disposed = false;
        const dispose = () => {
            disposed = true;
            for (const entry of deferredSources.values()) entry.release?.();
            deferredSources.clear();
            for (const image of images.values()) releaseSnapshotImage(image.imgElement);
            images.clear();
        };
        const lazyMode = Number.isFinite(sourcePixels) && sourcePixels > MAX_SOURCE_PIXELS;
        for (const entry of sources) entry.release = this.imageProcessor.retainSource?.(entry.source);
        if (lazyMode) {
            for (const entry of sources) deferredSources.set(entry.id, entry);
        }
        const copyOneSource = async ({ id, metadata, source, width, height, release }, entrySignal) => {
            try {
                throwIfAborted(entrySignal);
                const bitmap = await copyImageForSnapshot(source, width, height);
                if (disposed || entrySignal?.aborted) {
                    releaseSnapshotImage(bitmap);
                    throw abortError(entrySignal?.reason);
                }
                images.set(id, { ...metadata, imgElement: bitmap });
            } finally {
                release?.();
            }
        };
        // Start copying every source before yielding when combined pixels fit within the budget.
        // Larger multi-image walls decode lazily per tile/group and release bitmaps immediately after.
        const copyPromise = lazyMode
            ? Promise.resolve([])
            : Promise.allSettled(sources.map(entry => copyOneSource(entry, signal)));
        let copies;
        try { copies = await waitWithSignal(copyPromise, signal); }
        catch (error) { dispose(); throw error; }
        const failure = copies.find(copy => copy.status === 'rejected');
        if (failure) { dispose(); throw failure.reason; }
        try { throwIfAborted(signal); }
        catch (error) { dispose(); throw error; }
        const ensureEntryImages = async (imageIds, entrySignal = signal) => {
            for (const id of new Set(imageIds || [])) {
                if (images.has(id)) continue;
                const entry = deferredSources.get(id);
                if (!entry) continue;
                deferredSources.delete(id);
                await copyOneSource(entry, entrySignal);
            }
        };
        const releaseImage = id => {
            const existing = images.get(id);
            if (!existing) return;
            releaseSnapshotImage(existing.imgElement);
            images.delete(id);
        };
        return { grid, processor, imageIds, dispose, ensureEntryImages, releaseImage };
    }

    async runExport({
        withImages = false, filename, progress, preflight, generate,
        captureSnapshot, selectEntries, entryImageIds, maxBytes, limitErrorKey, signal: externalSignal
    }) {
        if (this.busy) { alert(i18n.t('export_busy')); return; }
        const job = { controller: new AbortController(), cancelled: false, committing: false, writer: null, abortOutput: null };
        const { signal } = job.controller;
        const onExternalAbort = () => {
            if (!job.committing) job.controller.abort(abortError(externalSignal.reason));
        };
        if (externalSignal?.aborted) onExternalAbort();
        else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
        this.busy = true;
        this.activeJob = job;
        let snapshot, snapshotPromise, sink, sinkPromise, writer;
        let outputClosed = false;
        let outputAborted = false;
        let abortPromise = null;
        let failureReason = abortError();
        const abortOutput = reason => {
            if (outputClosed || !sink || outputAborted) return abortPromise || Promise.resolve();
            outputAborted = true;
            failureReason = reason || failureReason;
            abortPromise = Promise.resolve().then(() => writer ? writer.abort(failureReason) : sink.abort(failureReason));
            return abortPromise;
        };
        job.abortOutput = abortOutput;
        try {
            this.showProgress(true, i18n.t(progress), 0);
            // The file picker must be invoked in the original click stack. Start snapshot
            // copying immediately afterward, before another interaction can mutate inputs.
            sinkPromise = openArchiveOutput(filename, {
                signal,
                maxBufferedBytes: MAX_EXPORT_BYTES,
                onCommitStart: () => {
                    job.committing = true;
                    const cancelButton = document.getElementById('btn-cancel-export');
                    if (cancelButton) cancelButton.disabled = true;
                }
            });
            snapshotPromise = (captureSnapshot || (snapshotSignal => this.createSnapshot(withImages, snapshotSignal)))(signal);
            [sink, snapshot] = await Promise.all([sinkPromise, snapshotPromise]);
            throwIfAborted(signal);
            if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
                throw new RangeError('Export maxBytes must be a non-negative safe integer.');
            }
            const outputMaxBytes = maxBytes === undefined ? sink.maxBytes : Math.min(sink.maxBytes, maxBytes);
            const limitKey = () => limitErrorKey || (maxBytes !== undefined && maxBytes < sink.maxBytes
                ? 'export_too_large'
                : sink.mode === 'memory' ? 'export_too_large' : 'archive_zip_limit');
            writer = new ZipWriter(sink, { signal, maxBytes: outputMaxBytes });
            job.writer = writer;
            job.abortOutput = abortOutput;
            // Report progress from the actual destination writes. Blob data is streamed by
            // ZipWriter, so only the current file size is used as a progress estimate.
            const sinkWrite = sink.write.bind(sink);
            let activeWrite = null;
            sink.write = async chunk => {
                throwIfAborted(signal);
                await sinkWrite(chunk);
                throwIfAborted(signal);
                if (activeWrite) {
                    activeWrite.written += chunk.byteLength;
                    const fraction = Math.min(1, activeWrite.written / activeWrite.expectedBytes);
                    const pct = 95 * (activeWrite.index + 0.5 + 0.5 * fraction) / activeWrite.count;
                    this.showProgress(true, i18n.t('writing_archive'), pct);
                }
            };
            const { grid, processor } = snapshot;
            const entries = selectEntries
                ? selectEntries(snapshot)
                : grid.getActiveCells().filter(cell => !withImages || cell.imageId);
            if (!entries.length) { alert(i18n.t(withImages ? 'alert_no_images' : 'alert_no_hexes')); return; }
            if (preflight) preflight(entries, grid, { mode: sink.mode, maxBytes: outputMaxBytes, snapshot });
            throwIfAborted(signal);
            const getEntryImageIds = entryImageIds || (entry => (entry?.imageId ? [entry.imageId] : []));
            const remainingByImageId = new Map();
            for (const entry of entries) {
                for (const id of new Set(getEntryImageIds(entry, grid).filter(Boolean))) {
                    remainingByImageId.set(id, (remainingByImageId.get(id) || 0) + 1);
                }
            }
            let bytes = 0;
            for (let index = 0; index < entries.length; index++) {
                throwIfAborted(signal);
                this.showProgress(true, i18n.t(progress), 95 * index / entries.length);
                const entry = entries[index];
                const entryIds = [...new Set(getEntryImageIds(entry, grid).filter(Boolean))];
                let output;
                try {
                    if (entryIds.length && snapshot.ensureEntryImages) {
                        await waitWithSignal(snapshot.ensureEntryImages(entryIds, signal), signal);
                    }
                    try { output = await waitWithSignal(generate(entry, grid, processor, { signal, job }), signal); }
                    catch (error) {
                        if (error?.name === 'AbortError') throw error;
                        throw new Error(entry?.label ? `${entry.label}: ${error.message}` : error.message);
                    }
                    throwIfAborted(signal);
                    if (!output?.blob || output.blob.size === 0) {
                        throw new Error(`${entry?.label ? `${entry.label}: ` : ''}${i18n.t('export_empty_result')}`);
                    }
                    bytes += output.blob.size;
                    if (bytes > outputMaxBytes) {
                        throw new Error(i18n.t(limitKey()));
                    }
                    const expectedBytes = Math.max(1, output.blob.size + 128);
                    activeWrite = { index, count: entries.length, written: 0, expectedBytes };
                    this.showProgress(true, i18n.t('writing_archive'), 95 * (index + 0.5) / entries.length);
                    try {
                        await writer.add(output.name, output.blob);
                    } catch (error) {
                        if (isArchiveLimitError(error)) {
                            throw new Error(i18n.t(limitKey()));
                        }
                        throw error;
                    }
                } finally {
                    activeWrite = null;
                    output = null;
                    for (const id of entryIds) {
                        const left = (remainingByImageId.get(id) || 0) - 1;
                        remainingByImageId.set(id, left);
                        if (left <= 0) snapshot.releaseImage?.(id);
                    }
                }
                throwIfAborted(signal);
                this.showProgress(true, i18n.t('writing_archive'), 95 * (index + 1) / entries.length);
                await waitWithSignal(yieldToUI(), signal);
            }
            throwIfAborted(signal);
            const result = await writer.close();
            outputClosed = true;
            this.showProgress(true, i18n.t('writing_archive'), 100);
            return { filename, count: result.count, bytes: result.bytes };
        } catch (error) {
            if (isArchiveLimitError(error) && sink) {
                const limitedByCaller = maxBytes !== undefined && maxBytes < sink.maxBytes;
                error = new Error(i18n.t(limitErrorKey || (limitedByCaller || sink.mode === 'memory' ? 'export_too_large' : 'archive_zip_limit')));
            }
            failureReason = error;
            if (error?.name === 'AbortError') {
                if (!signal.aborted) job.controller.abort(error);
                return;
            }
            if (!signal.aborted) job.controller.abort(error);
            console.error('Export failed:', error);
            alert(`${i18n.t('export_failed')} ${error.message}`);
        } finally {
            externalSignal?.removeEventListener('abort', onExternalAbort);
            // Promise.all can reject on either picker or snapshot failure while its sibling
            // still completes later. Await both and dispose any snapshot that arrived.
            const pending = await Promise.allSettled([sinkPromise, snapshotPromise].filter(Boolean));
            if (!sink) sink = pending.find(result => result.status === 'fulfilled' && result.value?.mode && typeof result.value?.abort === 'function')?.value;
            if (!snapshot) snapshot = pending.find(result => result.status === 'fulfilled' && typeof result.value?.dispose === 'function')?.value;
            snapshot?.dispose();
            if (sink && !outputClosed && !outputAborted) {
                try { await abortOutput(failureReason); }
                catch (error) { console.error('Could not abort export output:', error); }
            } else if (abortPromise) {
                try { await abortPromise; }
                catch (error) { console.error('Could not abort export output:', error); }
            }
            if (this.activeJob === job) {
                await this.imageProcessor?.ensureImagesReady?.();
                this.showProgress(false);
                this.activeJob = null;
                this.busy = false;
                if (typeof document?.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                    document.dispatchEvent(new CustomEvent('exportcomplete'));
                }
            }
        }
    }

    assertTileExportable(cell, grid, processor) {
        const raster = getTileRaster(cell, grid.config);
        const image = processor?.getImage(cell.imageId);
        const source = image && processor.getRotatedCanvasOrImage(image);
        const error = getTileRasterError(raster) ??
            (tileCropMissesSource(cell, grid.config, raster, source) ? 'print_crop_outside_source' : null);
        if (error) throw new Error(`${cell.label}: ${i18n.t(error)}`);
    }

    async renderTileBlob(cell, grid, processor) {
        const canvas = processor.createHexagonCanvas(cell, grid);
        if (!canvas) throw new Error(i18n.t('export_empty_result'));
        const format = grid.config.exportFormat === 'jpg' ? 'jpg' : 'png';
        let output = canvas;
        try {
            if (format === 'jpg') {
                output = document.createElement('canvas');
                output.width = canvas.width; output.height = canvas.height;
                const ctx = output.getContext('2d');
                if (!ctx) throw new Error(i18n.t('export_too_large'));
                ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, output.width, output.height); ctx.drawImage(canvas, 0, 0);
            }
            const blob = await new Promise(resolve => output.toBlob(resolve, format === 'jpg' ? 'image/jpeg' : 'image/png', grid.config.exportQuality));
            if (!blob || blob.size === 0) throw new Error(i18n.t('export_empty_result'));
            return { name: `hex_${cell.label}.${format}`, blob };
        } finally {
            canvas.width = 0; canvas.height = 0;
            if (output !== canvas) { output.width = 0; output.height = 0; }
        }
    }

    async exportHexesZip() {
        return this.runExport({
            withImages: true, filename: 'hexsplitter_heksy.zip', progress: 'generating_hex_images',
            selectEntries: snapshot => snapshot.grid.getActiveCells()
                .filter(cell => cell.imageId)
                .flatMap(cell => expandCellParts(cell, snapshot.grid.config))
                .sort((a, b) => String(a.imageId).localeCompare(String(b.imageId)) || a.label.localeCompare(b.label)),
            preflight: (cells, grid) => cells.forEach(cell => this.assertTileExportable(cell, grid)),
            generate: (cell, grid, processor) => {
                this.assertTileExportable(cell, grid, processor);
                return this.renderTileBlob(cell, grid, processor);
            }
        });
    }

    async exportSingleHex(cell) {
        if (this.busy) { alert(i18n.t('export_busy')); return; }
        if (!cell?.enabled || !cell.imageId) { alert(i18n.t('alert_no_images')); return; }
        this.busy = true;
        let snapshot = null;
        try {
            snapshot = await this.createSnapshot(true, undefined, {
                selectCells: grid => {
                    const target = grid.getCell(cell.q, cell.r);
                    return target?.enabled ? [target] : [];
                }
            });
            const snapCell = snapshot.grid.getCell(cell.q, cell.r);
            if (!snapCell?.enabled || !snapCell.imageId) throw new Error(i18n.t('alert_no_images'));
            const parts = expandCellParts(snapCell, snapshot.grid.config);
            if (!parts.length) throw new Error(i18n.t('export_empty_result'));
            parts.forEach(part => this.assertTileExportable(part, snapshot.grid, snapshot.processor));
            if (typeof globalThis.saveAs !== 'function') throw new Error('Download helper is unavailable.');
            const outputs = [];
            let totalBytes = 0;
            for (let i = 0; i < parts.length; i++) {
                const output = await this.renderTileBlob(parts[i], snapshot.grid, snapshot.processor);
                globalThis.saveAs(output.blob, output.name);
                outputs.push(output.name);
                totalBytes += output.blob.size;
                if (i < parts.length - 1) await yieldToUI();
            }
            return { filename: outputs[0], filenames: outputs, bytes: totalBytes };
        } catch (error) {
            console.error('Single hex export failed:', error);
            alert(`${i18n.t('export_failed')} ${error.message}`);
        } finally {
            snapshot?.dispose();
            await this.imageProcessor?.ensureImagesReady?.();
            this.busy = false;
            if (typeof document?.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                document.dispatchEvent(new CustomEvent('exportcomplete'));
            }
        }
    }

    getGroupsExportError(grid = this.gridManager, hasSource = id => {
        const image = this.imageProcessor.getImage(id);
        const source = image && this.imageProcessor.getRotatedCanvasOrImage(image);
        if (!source) return false;
        const width = source.naturalWidth || source.width || image.width;
        const height = source.naturalHeight || source.height || image.height;
        return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
    }) {
        const panelExport = grid.panelExport;
        if (!panelExport?.groups?.length) return 'alert_no_groups';
        try { validatePanelExport(panelExport, grid.config, grid.getAllCells()); }
        catch { return 'export_panel_invalid'; }
        for (const group of panelExport.groups) {
            const cells = resolveGroupCells(group, grid);
            if (!cells.every(cell => cell?.imageId && hasSource(cell.imageId))) return 'export_missing_image';
            try { getPanelRaster(getPanelGeometry(group, grid, panelExport.gapMm), grid); }
            catch (error) {
                return error.code === 'PANEL_EXPORT_TOO_LARGE' ? 'export_too_large' : 'export_panel_invalid';
            }
        }
        return null;
    }

    canExportGroups() {
        return this.getGroupsExportError() === null;
    }

    async renderPanelBlob(group, grid, processor) {
        const geometry = getPanelGeometry(group, grid, grid.panelExport.gapMm);
        const canvas = renderPanelCanvas(group, grid, processor, grid.panelExport.gapMm);
        try {
            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
            if (!blob || blob.size === 0) throw new Error(i18n.t('export_empty_result'));
            return { name: panelFilename(geometry), blob };
        } finally {
            canvas.width = 0;
            canvas.height = 0;
        }
    }

    async exportGroupsZip() {
        if (!this.gridManager.panelExport?.groups.length) {
            alert(i18n.t('alert_no_groups'));
            return;
        }
        return this.runExport({
            filename: 'hexsplitter_panels.zip', progress: 'generating_panel_images',
            captureSnapshot: signal => this.createSnapshot(true, signal, {
                selectCells: grid => {
                    try { validatePanelExport(grid.panelExport, grid.config, grid.getAllCells()); }
                    catch { throw new Error(i18n.t('export_panel_invalid')); }
                    return grid.panelExport.groups.flatMap(group => resolveGroupCells(group, grid));
                }
            }),
            selectEntries: snapshot => snapshot.grid.panelExport.groups,
            entryImageIds: (group, grid) => resolveGroupCells(group, grid).map(cell => cell?.imageId).filter(Boolean),
            preflight: (_groups, grid, { snapshot }) => {
                const errorKey = this.getGroupsExportError(grid, id => snapshot.imageIds.has(id));
                if (errorKey) throw new Error(i18n.t(errorKey));
            },
            generate: (group, grid, processor) => this.renderPanelBlob(group, grid, processor)
        });
    }

    async exportSingleGroup(groupId) {
        if (this.busy) { alert(i18n.t('export_busy')); return; }
        const group = this.gridManager.panelExport?.groups?.find(item => item.id === groupId);
        if (!group) { alert(i18n.t('export_panel_invalid')); return; }
        this.busy = true;
        let snapshot = null;
        try {
            snapshot = await this.createSnapshot(true, undefined, {
                selectCells: grid => {
                    const target = grid.panelExport?.groups?.find(item => item.id === groupId);
                    if (!target) throw new Error(i18n.t('export_panel_invalid'));
                    return resolveGroupCells(target, grid);
                }
            });
            const snapGroup = snapshot.grid.panelExport?.groups?.find(item => item.id === groupId);
            if (!snapGroup) throw new Error(i18n.t('export_panel_invalid'));
            const imageIds = resolveGroupCells(snapGroup, snapshot.grid).map(cell => cell?.imageId).filter(Boolean);
            await snapshot.ensureEntryImages(imageIds);
            const { name, blob } = await this.renderPanelBlob(snapGroup, snapshot.grid, snapshot.processor);
            if (typeof globalThis.saveAs !== 'function') throw new Error('Download helper is unavailable.');
            globalThis.saveAs(blob, name);
            return { filename: name, bytes: blob.size };
        } catch (error) {
            console.error('Single group export failed:', error);
            const message = error.code === 'PANEL_EXPORT_TOO_LARGE'
                ? i18n.t('export_too_large')
                : error.code === 'PANEL_MISSING_IMAGE'
                    ? i18n.t('export_missing_image')
                    : error.message;
            alert(`${i18n.t('export_failed')} ${message}`);
        } finally {
            snapshot?.dispose();
            await this.imageProcessor?.ensureImagesReady?.();
            this.busy = false;
            if (typeof document?.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                document.dispatchEvent(new CustomEvent('exportcomplete'));
            }
        }
    }

    async exportFrameSTL({ grouped = false, threeMF = false } = {}) {
        const config = this.gridManager.config;
        if (!config.frameEnable) { alert(i18n.t('alert_frames_disabled')); return; }
        const type = config.frameType ?? 'outline';
        const filename = threeMF ? 'hexsplitter_frames.3mf' : grouped
            ? `hexsplitter_frames_${type}_grouped.zip` : `hexsplitter_ramki_${type}_stl.zip`;
        return this.runExport({
            filename, progress: 'generating_stl_frames',
            selectEntries: ({ grid }) => {
                const plan = framePlan(grid);
                const invalid = plan.parts.find(({ frame }) => frame.error);
                if (invalid) throw new Error(`${invalid.part.label}: ${i18n.t(invalid.frame.error)}`);
                if (!plan.parts.length) return [];
                if (threeMF) return frame3mfEntries(plan);
                if (grouped) return [
                    ...plan.groups.map(group => ({ name: frameGroupFilename(group), frame: group.frame })),
                    { name: 'print-list.csv', text: framePrintList(plan.groups) }
                ];
                return plan.parts.map(({ part, frame }) => ({ name: `ramka_${part.label}.stl`, frame }));
            },
            generate: (entry, _grid, _processor, { signal }) => {
                if (threeMF) return render3mfEntry(entry, signal);
                const text = entry.text ?? FrameGenerator.buildMesh(entry.frame).stl();
                return { name: entry.name, blob: new Blob([text], { type: entry.frame ? 'application/sla' : 'text/csv' }) };
            }
        });
    }

}

export default ExportManager;
