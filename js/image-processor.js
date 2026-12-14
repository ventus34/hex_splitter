import HexMath from './hex-math.js';
import { cellKey } from './grid-topology.js';
import { expandCellParts } from './corner-seams.js';
import { assertImageDimensions, PROJECT_LIMITS } from './project-validation.js';
import { snapAxis } from './image-snap.js';

/** On success, the caller owns the returned object URL. */
export async function loadImageBlob(blob, name) {
    const image = new Image();
    const src = URL.createObjectURL(blob);
    let timeout;
    try {
        await new Promise((resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('Przekroczono czas wczytywania obrazu.')), 30_000);
            image.onload = resolve;
            image.onerror = cause => reject(new Error(`Nie można odczytać obrazu ${name}.`, { cause }));
            image.src = src;
        });
        const width = image.naturalWidth || image.width;
        const height = image.naturalHeight || image.height;
        assertImageDimensions(width, height);
        return { imgElement: image, src, width, height };
    } catch (error) {
        URL.revokeObjectURL(src);
        throw error;
    } finally {
        clearTimeout(timeout);
        image.onload = null;
        image.onerror = null;
    }
}

export function getTileRaster(cell, config) {
    const vertices = HexMath.getCellVertices(cell, config);
    if (!vertices.length) return null;
    const bounds = HexMath.getPolygonBounds(vertices);
    const nominal = HexMath.getHexDimensions(config.hexSize, config.orientation);
    const scale = config.dpi === 'original' && cell.cropRegion
        ? cell.cropRegion.w / nominal.width
        : HexMath.mmToPixels(1, config.dpi === 'original' ? 300 : config.dpi);
    if (!Number.isFinite(scale) || scale <= 0) return null;
    return {
        vertices, bounds, nominal,
        width: Math.max(1, Math.round(bounds.width * scale)),
        height: Math.max(1, Math.round(bounds.height * scale))
    };
}

export function getTileRasterError(raster) {
    if (!raster) return 'export_empty_result';
    const { width, height } = raster;
    return width > 16384 || height > 16384 || width * height > 64 * 1024 * 1024 ? 'export_too_large' : null;
}

const CROP_EPSILON = 1e-6;

export function getTileSourceRect(cell, config, { bounds, nominal }) {
    const crop = cell.cropRegion;
    const center = HexMath.axialToPixel(cell.q, cell.r, config.hexSize, config.orientation, config.gap, config.stagger);
    const scaleX = crop.w / nominal.width, scaleY = crop.h / nominal.height;
    return {
        x: crop.x + (bounds.minX - center.x + nominal.width / 2) * scaleX,
        y: crop.y + (bounds.minY - center.y + nominal.height / 2) * scaleY,
        w: bounds.width * scaleX, h: bounds.height * scaleY
    };
}

export function tileCropMissesSource(cell, config, raster, source) {
    const width = source?.naturalWidth || source?.width;
    const height = source?.naturalHeight || source?.height;
    if (!cell.cropRegion || !raster || !(width > 0 && height > 0)) return false;
    const { x, y, w, h } = getTileSourceRect(cell, config, raster);
    return x >= width - CROP_EPSILON || y >= height - CROP_EPSILON ||
        x + w <= CROP_EPSILON || y + h <= CROP_EPSILON;
}

class ImageProcessor {
    constructor() {
        // Obrazy załadowane przez użytkownika
        // Klucz: id (string), Wartość: { id, name, imgElement, width, height, src }
        this.images = new Map();
        this.retainedSources = new WeakMap();
        
        // Aktywny obraz dla trybu "single image"
        this.activeImageId = null;
    }

    /**
     * Wczytuje grafikę z pliku i dodaje do biblioteki
     */
    async addImage(file) {
        if (!file || file.size > PROJECT_LIMITS.maxImageBytes) {
            throw new Error('Plik obrazu jest zbyt duży. Maksymalny rozmiar to 50 MiB.');
        }
        const source = await loadImageBlob(file, file.name || 'image');
        const id = 'img_' + Math.random().toString(36).slice(2, 11);
        const image = { ...source, id, name: file.name };
        this.images.set(id, image);
        if (!this.activeImageId) this.activeImageId = id;
        return image;
    }

    // Keep the pixels available until a pending export has copied this source.
    retainSource(source) {
        const retained = this.retainedSources.get(source) ?? { count: 0 };
        retained.count++;
        this.retainedSources.set(source, retained);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (--retained.count === 0) {
                this.retainedSources.delete(source);
                retained.dispose?.();
            }
        };
    }

    disposeSource(source, dispose) {
        const retained = this.retainedSources.get(source);
        if (retained) retained.dispose = dispose;
        else dispose();
    }

    releaseRotatedCanvas(imgObj) {
        const canvas = imgObj?.rotatedCanvas;
        if (!canvas) return;
        imgObj.rotatedCanvas = null;
        this.disposeSource(canvas, () => {
            canvas.width = 0;
            canvas.height = 0;
        });
    }

    /**
     * Usuwa grafikę z biblioteki
     */
    removeImage(id) {
        const imgObj = this.images.get(id);
        if (imgObj) {
            const { imgElement, src } = imgObj;
            const dispose = () => {
                if (src?.startsWith('blob:')) URL.revokeObjectURL(src);
                if (imgElement) imgElement.src = '';
            };
            this.releaseRotatedCanvas(imgObj);
            if (imgElement) this.disposeSource(imgElement, dispose);
            else dispose();
            imgObj.imgElement = null;
            this.images.delete(id);
        }
        if (this.activeImageId === id) {
            const keys = Array.from(this.images.keys());
            this.activeImageId = keys.length > 0 ? keys[0] : null;
        }
    }

    /**
     * Czyści całą bibliotekę i niszczy obiekty z pamięci
     */
    clearAll() {
        for (const id of this.images.keys()) {
            this.removeImage(id);
        }
        this.activeImageId = null;
    }

    /**
     * Pobiera grafikę o określonym ID
     */
    getImage(id) {
        return this.images.get(id);
    }

    /**
     * Pobiera listę wszystkich załadowanych grafik
     */
    getAllImages() {
        return Array.from(this.images.values());
    }

    /**
     * Zmienia rotację obrazu na określony kąt w stopniach (0-360)
     * @param {string} id - ID obrazu
     * @param {number} angle - kąt obrotu w stopniach (0-360)
     */
    rotateImage(id, angle = 0) {
        const imageObj = this.getImage(id);
        if (!imageObj) return null;

        let targetRotation = angle % 360;
        if (targetRotation < 0) targetRotation += 360;

        imageObj.rotation = targetRotation;

        // Zaktualizuj buforowany obrócony canvas
        if (targetRotation === 0) {
            this.releaseRotatedCanvas(imageObj);
        } else {
            const rad = (targetRotation * Math.PI) / 180;
            const cos = Math.abs(Math.cos(rad));
            const sin = Math.abs(Math.sin(rad));

            const newWidth = Math.round(imageObj.width * cos + imageObj.height * sin);
            const newHeight = Math.round(imageObj.width * sin + imageObj.height * cos);
            if (newWidth > 32768 || newHeight > 32768 || newWidth * newHeight > PROJECT_LIMITS.maxImagePixels) {
                throw new Error('Obrócony obraz przekracza dozwolony rozmiar.');
            }

            const canvas = document.createElement('canvas');
            canvas.width = newWidth;
            canvas.height = newHeight;

            const ctx = canvas.getContext('2d');
            if (!ctx) {
                canvas.width = 0;
                canvas.height = 0;
                throw new Error('Canvas rendering is unavailable.');
            }
            ctx.translate(canvas.width / 2, canvas.height / 2);
            ctx.rotate(rad);
            ctx.drawImage(imageObj.imgElement, -imageObj.width / 2, -imageObj.height / 2);
            this.releaseRotatedCanvas(imageObj);
            imageObj.rotatedCanvas = canvas;
        }

        return imageObj;
    }

    /**
     * Zwraca obrócony canvas lub oryginalny element obrazu
     */
    getRotatedCanvasOrImage(imageObj) {
        if (!imageObj) return null;
        return imageObj.rotatedCanvas || imageObj.imgElement;
    }

    /** Ensure source images remain decoded in browser caches after heavy canvas exports. */
    async ensureImagesReady() {
        const probe = typeof document?.createElement === 'function' ? document.createElement('canvas') : null;
        const probeCtx = probe ? probe.getContext?.('2d') : null;
        if (probe) { probe.width = 1; probe.height = 1; }
        try {
            for (const imageObj of this.images.values()) {
                let img = imageObj.imgElement;
                if (img && imageObj.src && (!img.complete || img.naturalWidth === 0) && typeof Image === 'function') {
                    try {
                        const reloaded = new Image();
                        await new Promise((resolve, reject) => {
                            reloaded.onload = resolve;
                            reloaded.onerror = reject;
                            reloaded.src = imageObj.src;
                        });
                        imageObj.imgElement = reloaded;
                        img = reloaded;
                    } catch { /* Keep existing image element if reload fails. */ }
                }
                if (img && typeof img.decode === 'function') {
                    try { await img.decode(); } catch { /* Ignore decode errors for non-decodable or SVG sources. */ }
                }
                if (imageObj.rotation && (!imageObj.rotatedCanvas || imageObj.rotatedCanvas.width === 0 || imageObj.rotatedCanvas.height === 0)) {
                    try { this.rotateImage(imageObj.id, imageObj.rotation); } catch {}
                }
                const source = this.getRotatedCanvasOrImage(imageObj);
                if (probeCtx && source) {
                    try { probeCtx.drawImage(source, 0, 0, 1, 1); } catch {}
                }
            }
        } finally {
            if (probe) { probe.width = 0; probe.height = 0; }
        }
    }

    /**
     * Mapuje pojedynczy obraz na całą siatkę heksów
     * Oblicza regiony kadrowania (cropRegion) dla każdej komórki
     */
    recalculateSingleImageMapping(gridManager, drag) {
        const imageId = this.activeImageId;
        if (!imageId) {
            gridManager.clearImageAssignments();
            return;
        }

        const imageObj = this.getImage(imageId);
        if (!imageObj) {
            gridManager.clearImageAssignments();
            return;
        }

        const bbox = gridManager.getImageBounds();
        if (bbox.width === 0 || bbox.height === 0) return;

        const imgWidth = imageObj.rotatedCanvas ? imageObj.rotatedCanvas.width : imageObj.width;
        const imgHeight = imageObj.rotatedCanvas ? imageObj.rotatedCanvas.height : imageObj.height;

        const imgAspect = imgWidth / imgHeight;
        const gridAspect = bbox.width / bbox.height;

        let scale; // piksele obrazu na mm siatki
        if (imgAspect > gridAspect) {
            // Obraz jest szerszy niż siatka (dopasowanie do wysokości)
            scale = imgHeight / bbox.height;
        } else {
            // Obraz jest wyższy niż siatka (dopasowanie do szerokości)
            scale = imgWidth / bbox.width;
        }

        // Zastosuj współczynnik powiększenia obrazu (zoomFactor) z właściwości obrazu
        const zoomFactor = imageObj.zoom || 1.0;
        const effectiveScale = scale / zoomFactor;

        // Wymiary siatki w pikselach przy efektywnej skali
        const gridWidthPx = bbox.width * effectiveScale;
        const gridHeightPx = bbox.height * effectiveScale;

        // Offset centrujący przy efektywnej skali
        const offsetX = (imgWidth - gridWidthPx) / 2;
        const offsetY = (imgHeight - gridHeightPx) / 2;

        // Przesunięcie (panning) w mm
        let shiftX = gridManager.config.singleImageOffsetX || 0;
        let shiftY = gridManager.config.singleImageOffsetY || 0;

        // Clamp shiftX i shiftY tak, aby siatka nie wychodziła poza granice obrazu.
        // Ograniczamy przesunięcie w danej osi tylko jeśli obraz jest większy niż siatka (offset > 0).
        const maxShiftXMm = Math.max(0, offsetX / effectiveScale);
        const maxShiftYMm = Math.max(0, offsetY / effectiveScale);

        const xAlignment = snapAxis(drag?.x ?? shiftX, -maxShiftXMm, maxShiftXMm, drag?.tolerance);
        const yAlignment = snapAxis(drag?.y ?? shiftY, -maxShiftYMm, maxShiftYMm, drag?.tolerance);
        shiftX = xAlignment.position;
        shiftY = yAlignment.position;

        // Zapisz zclampowane wartości z powrotem do konfiguracji siatki
        gridManager.config.singleImageOffsetX = shiftX;
        gridManager.config.singleImageOffsetY = shiftY;

        const hexSize = gridManager.config.hexSize;
        const orientation = gridManager.config.orientation;
        const gap = gridManager.config.gap;

        // Pobierz wymiary fizyczne jednego heksa
        const hexDim = HexMath.getHexDimensions(hexSize, orientation);
        const imageOffsets = gridManager.getImageOffsets();
        const topLeft = cell => {
            const pos = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, gridManager.config.stagger);
            const offset = imageOffsets.get(cellKey(cell.q, cell.r)) ?? { x: 0, y: 0 };
            return { x: pos.x + offset.x - hexDim.width / 2, y: pos.y + offset.y - hexDim.height / 2 };
        };
        const cells = gridManager.getActiveCells();
        const editable = cells.filter(cell => !cell.locked && !cell.skipArtwork);
        const anchor = cells.find(cell => cell.locked && cell.imageId === imageId && cell.cropRegion);
        const origin = { x: bbox.minX + shiftX, y: bbox.minY + shiftY };
        const anchorOrigin = anchor && topLeft(anchor);
        const cropAt = (cell, from, x, y, scaleX, scaleY) => {
            const top = topLeft(cell);
            return {
                x: x + (top.x - from.x) * scaleX, y: y + (top.y - from.y) * scaleY,
                w: hexDim.width * scaleX, h: hexDim.height * scaleY
            };
        };
        const anchored = anchor && editable.map(cell => cropAt(cell, anchorOrigin, anchor.cropRegion.x, anchor.cropRegion.y,
            anchor.cropRegion.w / hexDim.width, anchor.cropRegion.h / hexDim.height));
        // Keep the shared mapping only while it covers every editable part.
        // A locked crop cannot move, so refit the editable tiles together when the wall outgrows it.
        const fitsSource = anchored && editable.every((cell, index) =>
            expandCellParts({ ...cell, cropRegion: anchored[index] }, gridManager.config).every(part => {
                const raster = getTileRaster(part, gridManager.config);
                if (!raster) return false;
                const { x, y, w, h } = getTileSourceRect(part, gridManager.config, raster);
                return x >= -CROP_EPSILON && y >= -CROP_EPSILON &&
                    x + w <= imgWidth + CROP_EPSILON && y + h <= imgHeight + CROP_EPSILON;
            }));
        editable.forEach((cell, index) => {
            cell.imageId = imageId;
            cell.cropRegion = fitsSource ? anchored[index] :
                cropAt(cell, origin, offsetX, offsetY, effectiveScale, effectiveScale);
        });
        return { x: xAlignment.guide, y: yAlignment.guide };
    }

    /** Refit per-cell crops after an aspect ratio change, preserving their source centers. */
    recalculateMultiImageMapping(gridManager) {
        for (const cell of gridManager.getAllCells()) {
            if (!cell.enabled || cell.locked || !cell.imageId) continue;
            const imageObj = this.getImage(cell.imageId);
            if (imageObj) this.calculateCellCoverCrop(cell, imageObj, gridManager, cell.cropRegion);
        }
    }

    recalculateSpanImageMapping(gridManager, imageId, zoom, refitUngrouped = imageId !== undefined) {
        const groups = new Map();
        for (const cell of gridManager.getActiveCells()) {
            if (!cell.imageId || (imageId !== undefined && cell.imageId !== imageId)) continue;
            if (!cell.groupId) {
                const image = refitUngrouped && this.getImage(cell.imageId);
                if (image) this.calculateCellCoverCrop(cell, image, gridManager, cell.cropRegion);
                continue;
            }
            if (!groups.has(cell.groupId)) groups.set(cell.groupId, []);
            groups.get(cell.groupId).push(cell);
        }
        for (const cells of groups.values()) {
            const first = cells[0];
            this.recalculateGroupImageMapping(
                gridManager, cells, first.imageId,
                zoom ?? (first.groupZoom || 1), first.groupShiftX || 0, first.groupShiftY || 0
            );
        }
    }

    /**
     * Mapuje pojedynczy obraz na grupę heksów (tryb "span")
     * Oblicza regiony kadrowania dla każdej komórki w grupie.
     */
    recalculateGroupImageMapping(gridManager, groupCells, imageId, zoomFactor = 1.0, shiftX = 0, shiftY = 0, tolerance = 0) {
        if (!imageId || !groupCells?.length || groupCells.some(cell => cell.locked)) return;

        const imageObj = this.getImage(imageId);
        if (!imageObj) return;

        const bbox = gridManager.getImageBounds(groupCells);
        if (bbox.width === 0 || bbox.height === 0) return;

        const imgWidth = imageObj.rotatedCanvas ? imageObj.rotatedCanvas.width : imageObj.width;
        const imgHeight = imageObj.rotatedCanvas ? imageObj.rotatedCanvas.height : imageObj.height;

        const imgAspect = imgWidth / imgHeight;
        const gridAspect = bbox.width / bbox.height;

        let scale; // piksele obrazu na mm grupy siatki
        if (imgAspect > gridAspect) {
            // Obraz jest szerszy niż grupa heksów (dopasowanie do wysokości)
            scale = imgHeight / bbox.height;
        } else {
            // Obraz jest wyższy niż grupa heksów (dopasowanie do szerokości)
            scale = imgWidth / bbox.width;
        }

        const effectiveScale = scale / zoomFactor;

        // Wymiary grupy w pikselach przy efektywnej skali
        const gridWidthPx = bbox.width * effectiveScale;
        const gridHeightPx = bbox.height * effectiveScale;

        // Offset centrujący przy efektywnej skali
        const offsetX = (imgWidth - gridWidthPx) / 2;
        const offsetY = (imgHeight - gridHeightPx) / 2;

        // Clamp shiftX i shiftY tak, aby grupa nie wychodziła poza granice obrazu
        const maxShiftXMm = Math.max(0, offsetX / effectiveScale);
        const maxShiftYMm = Math.max(0, offsetY / effectiveScale);

        const xAlignment = snapAxis(shiftX, -maxShiftXMm, maxShiftXMm, tolerance);
        const yAlignment = snapAxis(shiftY, -maxShiftYMm, maxShiftYMm, tolerance);
        const clampedShiftX = xAlignment.position, clampedShiftY = yAlignment.position;

        const hexSize = gridManager.config.hexSize;
        const orientation = gridManager.config.orientation;
        const gap = gridManager.config.gap;

        // Pobierz wymiary fizyczne jednego heksa
        const hexDim = HexMath.getHexDimensions(hexSize, orientation);
        const imageOffsets = gridManager.getImageOffsets(groupCells);

        groupCells.forEach(cell => {
            if (!cell.enabled) return;

            // Środek heksa w układzie siatki (w mm)
            const stagger = gridManager.config.stagger || 'left';
            const pos = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
            const imgOffset = imageOffsets.get(cellKey(cell.q, cell.r)) ?? { x: 0, y: 0 };

            // Oblicz bounding box heksa w mm (względem minX/minY grupy)
            const leftMm = pos.x + imgOffset.x - hexDim.width / 2 - bbox.minX;
            const topMm = pos.y + imgOffset.y - hexDim.height / 2 - bbox.minY;

            // Przelicz na piksele w pliku źródłowym (odejmując shiftX / shiftY)
            const x = (leftMm - clampedShiftX) * effectiveScale + offsetX;
            const y = (topMm - clampedShiftY) * effectiveScale + offsetY;
            const w = hexDim.width * effectiveScale;
            const h = hexDim.height * effectiveScale;

            cell.imageId = imageId;
            cell.cropRegion = { x, y, w, h };
            cell.groupShiftX = clampedShiftX;
            cell.groupShiftY = clampedShiftY;
            cell.groupZoom = zoomFactor;
        });
        return { x: xAlignment.guide, y: yAlignment.guide };
    }

    /**
     * Mapuje pojedynczy obraz do pojedynczego heksu (dopasowanie Cover)
     */
    calculateCellCoverCrop(cell, imageObj, gridManager, previousCrop = null) {
        if (cell.locked) return;
        const hexSize = gridManager.config.hexSize;
        const orientation = gridManager.config.orientation;
        
        const hexDim = HexMath.getHexDimensions(hexSize, orientation);
        const imgWidth = imageObj.rotatedCanvas ? imageObj.rotatedCanvas.width : imageObj.width;
        const imgHeight = imageObj.rotatedCanvas ? imageObj.rotatedCanvas.height : imageObj.height;

        const cellAspect = hexDim.width / hexDim.height;
        const imgAspect = imgWidth / imgHeight;

        let x = 0, y = 0, w = imgWidth, h = imgHeight;

        if (imgAspect > cellAspect) {
            // Obraz jest szerszy
            w = imgHeight * cellAspect;
            x = (imgWidth - w) / 2;
        } else {
            // Obraz jest wyższy
            h = imgWidth / cellAspect;
            y = (imgHeight - h) / 2;
        }

        // Zastosuj zoom (skala od 1.0 w górę)
        const scale = imageObj.zoom || 1.0;
        const zoomedW = w / scale;
        const zoomedH = h / scale;
        
        // Wycentruj pomniejszony kadr
        x = x + (w - zoomedW) / 2;
        y = y + (h - zoomedH) / 2;
        if (previousCrop) {
            const centerX = previousCrop.x + previousCrop.w / 2;
            const centerY = previousCrop.y + previousCrop.h / 2;
            x = Math.max(0, Math.min(imgWidth - zoomedW, centerX - zoomedW / 2));
            y = Math.max(0, Math.min(imgHeight - zoomedH, centerY - zoomedH / 2));
        }

        cell.imageId = imageObj.id;
        cell.cropRegion = { x, y, w: zoomedW, h: zoomedH };
    }

    /**
     * Tworzy przycięty canvas dla konkretnego heksu (z przezroczystością)
     * @param {CellState} cell - Stan komórki heksagonalnej
     * @param {GridManager} gridManager - Konfiguracja siatki
     * @returns {HTMLCanvasElement|null}
     */
    /**
     * Tworzy przycięty canvas dla konkretnego heksu (z przezroczystością)
     * @param {CellState} cell - Stan komórki heksagonalnej
     * @param {GridManager} gridManager - Konfiguracja siatki
     * @returns {HTMLCanvasElement|null}
     */
    createHexagonCanvas(cell, gridManager) {
        if (!cell.enabled || !cell.imageId) return null;

        const imageObj = this.getImage(cell.imageId);
        if (!imageObj) return null;

        const config = gridManager.config;
        const raster = getTileRaster(cell, config);
        if (!raster) return null;
        const { vertices, bounds, width, height } = raster;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        ctx.beginPath();
        vertices.forEach((point, index) => {
            const x = (point.x - bounds.minX) * width / bounds.width;
            const y = (point.y - bounds.minY) * height / bounds.height;
            if (index === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.closePath();
        ctx.clip();

        const source = this.getRotatedCanvasOrImage(imageObj);
        const crop = cell.cropRegion ?? {
            x: 0, y: 0, w: source.naturalWidth || source.width, h: source.naturalHeight || source.height
        };
        // The crop is anchored to the nominal hex so cutting only masks the source.
        const rect = getTileSourceRect({ ...cell, cropRegion: crop }, config, raster);
        ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, width, height);

        return canvas;
    }
}

export default ImageProcessor;
