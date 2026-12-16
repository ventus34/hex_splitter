import { i18n } from './i18n.js';
import { loadImageBlob } from './image-processor.js';
import ProjectStore from './project-store.js';
import { parseBoundedNumber, PROJECT_LIMITS } from './project-validation.js';

function updateResolution(item, image) {
    const { width, height } = image.rotatedCanvas ?? image;
    item.querySelector('.image-resolution').textContent = `${width}x${height} px`;
}

export default class ImageLibrary {
    constructor({ grid, imageProcessor, canEdit, runEdit, onChange, onModeChange, onCardAdded }) {
        this.grid = grid;
        this.processor = imageProcessor;
        this.canEdit = canEdit;
        this.runEdit = runEdit;
        this.onChange = onChange;
        this.onModeChange = onModeChange;
        this.onCardAdded = onCardAdded;
        this.list = document.getElementById('image-list');
        this.template = document.getElementById('image-item-template');
        this.mainSelect = document.getElementById('select-main-image');
        this.mainWrapper = document.querySelector('.single-image-select-wrapper');
        this.dropzone = document.getElementById('dropzone');
        const fileInput = document.getElementById('file-input');

        this.dropzone.addEventListener('click', event => {
            if (event.target !== fileInput && this.canEdit()) fileInput.click();
        });
        this.dropzone.addEventListener('dragover', event => {
            event.preventDefault();
            if (this.canEdit()) this.dropzone.classList.add('dragover');
        });
        this.dropzone.addEventListener('dragleave', () => this.dropzone.classList.remove('dragover'));
        this.dropzone.addEventListener('drop', event => {
            event.preventDefault();
            this.dropzone.classList.remove('dragover');
            this.addFiles(event.dataTransfer.files);
        });
        fileInput.addEventListener('change', () => {
            const files = Array.from(fileInput.files);
            fileInput.value = '';
            this.addFiles(files);
        });
        for (const radio of document.querySelectorAll('input[name="image-mode"]')) {
            radio.addEventListener('change', () => {
                if (!this.canEdit() || this.grid.getActiveCells().some(cell => cell.locked && cell.imageId)) {
                    for (const input of document.querySelectorAll('input[name="image-mode"]')) input.checked = input.value === this.previousMode;
                    if (this.canEdit()) alert(i18n.t('edit_locked'));
                    return;
                }
                if (this.mode === 'single') this.processor.recalculateSingleImageMapping(this.grid);
                else this.grid.clearImageAssignments();
                this.syncMode();
                this.onModeChange();
                this.onChange();
            });
        }
        this.mainSelect.addEventListener('change', () => {
            this.setActive(this.mainSelect.value || null);
        });
        this.previousMode = this.mode;
    }

    get mode() {
        return document.querySelector('input[name="image-mode"]:checked')?.value || 'single';
    }

    syncMode() {
        this.previousMode = this.mode;
        const single = this.mode === 'single';
        const image = this.processor.getImage(this.processor.activeImageId);
        this.mainWrapper.classList.toggle('hidden', !single);
        if (single && image) this.grid.config.singleImageScale = image.zoom ?? 1;
    }

    setActive(id) {
        if (!this.canEdit() || this.grid.getActiveCells().some(cell => cell.locked && cell.imageId && cell.imageId !== id)) {
            this.mainSelect.value = this.processor.activeImageId ?? '';
            if (this.canEdit()) alert(i18n.t('edit_locked'));
            return false;
        }
        this.processor.activeImageId = id;
        this.mainSelect.value = id ?? '';
        this.processor.recalculateSingleImageMapping(this.grid);
        this.syncMode();
        this.onChange();
        return true;
    }

    refresh({ autoSelect = false } = {}) {
        const images = this.processor.getAllImages();
        const emptyMessage = this.list.querySelector('.empty-list-text');
        if (images.length === 0) {
            const message = emptyMessage ?? document.createElement('p');
            message.className = 'empty-list-text';
            message.textContent = i18n.t('no_images_loaded');
            if (!emptyMessage) this.list.append(message);
        } else {
            emptyMessage?.remove();
        }

        const countBadge = document.getElementById('image-count-badge');
        if (countBadge) {
            countBadge.textContent = String(images.length);
            countBadge.hidden = images.length === 0;
        }
        this.mainSelect.replaceChildren(new Option(i18n.t('select_image_placeholder'), ''));
        for (const { id, name } of images) this.mainSelect.add(new Option(name, id));
        if (!this.processor.getImage(this.processor.activeImageId)) {
            this.processor.activeImageId = autoSelect ? images[0]?.id ?? null : null;
        }
        this.mainSelect.value = this.processor.activeImageId ?? '';
        this.syncMode();
    }

    setReadOnly(readOnly) {
        this.dropzone.setAttribute('aria-disabled', String(readOnly));
        this.list.querySelectorAll('.image-item').forEach(item => { item.draggable = !readOnly; });
    }

    clear() {
        this.processor.clearAll();
        this.list.replaceChildren();
        this.grid.config.singleImageScale = 1;
        this.refresh();
    }

    addFiles(files) {
        if (!files.length) return;
        return this.runEdit(async canFinish => {
            for (const file of files) {
                if (!canFinish()) break;
                if (!file.type.startsWith('image/')) continue;
                let image;
                try {
                    if (this.processor.images.size >= PROJECT_LIMITS.maxImages) {
                        throw new Error('Osiągnięto limit liczby obrazów w projekcie.');
                    }
                    image = await this.processor.addImage(file);
                    if (!canFinish()) {
                        this.processor.removeImage(image.id);
                        break;
                    }
                    const pixels = this.processor.getAllImages().reduce((sum, item) => sum + item.width * item.height, 0);
                    if (pixels > PROJECT_LIMITS.maxTotalImagePixels) {
                        throw new Error('Łączna rozdzielczość obrazów w projekcie jest zbyt duża.');
                    }
                    await ProjectStore.save(image.id, image.name, file, image.width, image.height);
                    this.addCard(image);
                } catch (error) {
                    if (image) this.processor.removeImage(image.id);
                    console.error('Nie udało się załadować obrazu:', error);
                }
            }
            this.refresh({ autoSelect: true });
            if (this.mode === 'single' && this.processor.activeImageId) {
                this.processor.recalculateSingleImageMapping(this.grid);
            }
            this.onChange();
        });
    }

    addCard(image) {
        const item = this.template.content.firstElementChild.cloneNode(true);
        item.dataset.id = image.id;
        item.draggable = this.canEdit();
        item.querySelector('img').src = image.src;
        item.querySelector('.image-name').textContent = image.name;
        updateResolution(item, image);

        item.querySelector('.btn-remove-image').addEventListener('click', event => {
            event.stopPropagation();
            this.removeImage(image.id, item);
        });
        item.addEventListener('dragstart', event => {
            if (!this.canEdit()) {
                event.preventDefault();
                return;
            }
            event.dataTransfer.setData('text/plain', image.id);
            item.classList.add('dragging');
        });
        item.addEventListener('dragend', () => item.classList.remove('dragging'));

        this.list.querySelector('.empty-list-text')?.remove();
        this.list.append(item);
        this.onCardAdded();
    }

    removeImage(id, item) {
        return this.runEdit(async () => {
            if (this.grid.hasLockedCells(id)) { alert(i18n.t('edit_locked')); return; }
            try {
                await ProjectStore.delete(id);
            } catch (error) {
                console.error('Nie udało się usunąć obrazu z lokalnej bazy.', error);
                return;
            }
            this.processor.removeImage(id);
            item.remove();
            this.refresh({ autoSelect: true });
            if (this.mode === 'single') this.processor.recalculateSingleImageMapping(this.grid);
            else this.grid.clearImageAssignments(id);
            this.onChange();
        });
    }

    changeRotation(id, angle) {
        return this.runEdit(async () => {
            const image = this.processor.getImage(id);
            if (!image || this.grid.hasLockedCells(id)) return false;
            const previous = image.rotation ?? 0;
            if (angle === previous) return true;
            try {
                this.processor.rotateImage(id, angle);
                await ProjectStore.updateRotation(id, angle);
            } catch (error) {
                if (image.rotation !== previous) this.processor.rotateImage(id, previous);
                console.error('Nie udało się zapisać obrotu obrazu.', error);
                return false;
            }
            this.refreshResolution(image);
            this.remapImage(image);
            this.onChange();
            return true;
        });
    }

    changeZoom(id, zoom) {
        return this.runEdit(async () => {
            const image = this.processor.getImage(id);
            if (!image || this.grid.hasLockedCells(id)) return false;
            try {
                await ProjectStore.updateZoom(id, zoom);
            } catch (error) {
                console.error('Nie udało się zapisać powiększenia obrazu.', error);
                return false;
            }
            image.zoom = zoom;
            if (this.mode === 'single' && id === this.processor.activeImageId) {
                this.grid.config.singleImageScale = zoom;
            }
            this.remapImage(image, zoom);
            this.onChange();
            return true;
        });
    }

    remapImage(image, zoom) {
        switch (this.mode) {
            case 'single':
                if (this.processor.activeImageId === image.id) this.processor.recalculateSingleImageMapping(this.grid);
                break;
            case 'multi':
                for (const cell of this.grid.getAllCells()) {
                    if (cell.imageId === image.id) {
                        this.processor.calculateCellCoverCrop(cell, image, this.grid, zoom === undefined ? null : cell.cropRegion);
                    }
                }
                break;
            case 'span':
                this.processor.recalculateSpanImageMapping(this.grid, image.id, zoom);
                break;
        }
    }

    captureTransforms() {
        return this.processor.getAllImages().map(({ id, rotation, zoom }) => ({
            id, rotation: rotation ?? 0, zoom: zoom ?? 1
        }));
    }

    refreshResolution(image) {
        const item = this.list.querySelector(`.image-item[data-id="${CSS.escape(image.id)}"]`);
        if (item) updateResolution(item, image);
    }

    applyTransforms(transforms) {
        for (const { id, rotation, zoom } of transforms) {
            const image = this.processor.getImage(id);
            if (!image) continue;
            if ((image.rotation ?? 0) !== rotation) this.processor.rotateImage(id, rotation);
            image.zoom = zoom;
            this.refreshResolution(image);
        }
    }

    async restore() {
        const savedImages = await ProjectStore.getAll().catch(error => {
            console.error('Nie udało się odczytać obrazów z lokalnej bazy projektu.', error);
            return [];
        });
        let totalPixels = 0;
        let skipped = 0;
        for (const saved of savedImages) {
            let source;
            try {
                if (this.processor.images.size >= PROJECT_LIMITS.maxImages) throw new Error('Osiągnięto limit liczby obrazów.');
                if (!(saved.blob instanceof Blob)) throw new Error('Brakuje danych obrazu.');
                source = await loadImageBlob(saved.blob, saved.name || saved.id);
                if (source.width !== saved.width || source.height !== saved.height) {
                    throw new Error('Wymiary nie zgadzają się z metadanymi obrazu.');
                }
                const pixels = source.width * source.height;
                if (totalPixels + pixels > PROJECT_LIMITS.maxTotalImagePixels) {
                    throw new Error('Łączna rozdzielczość obrazów jest zbyt duża.');
                }
                if (typeof source.imgElement.decode === 'function') await source.imgElement.decode().catch(() => {});
                const image = {
                    ...source,
                    id: saved.id,
                    name: typeof saved.name === 'string' ? saved.name : 'image',
                    rotation: parseBoundedNumber(saved.rotation, 0, 0, 360),
                    zoom: parseBoundedNumber(saved.zoom, 1, 1, 5)
                };
                this.processor.images.set(image.id, image);
                if (image.rotation !== 0) this.processor.rotateImage(image.id, image.rotation);
                this.addCard(image);
                totalPixels += pixels;
            } catch (error) {
                if (this.processor.getImage(saved.id)) this.processor.removeImage(saved.id);
                else if (source) URL.revokeObjectURL(source.src);
                console.warn(`Pominięto uszkodzony obraz projektu (${saved.id}).`, error);
                skipped++;
            }
        }
        if (skipped > 0) {
            const warning = i18n.locale === 'en'
                ? `${skipped} saved image${skipped === 1 ? '' : 's'} could not be restored. The original data remain in local storage.`
                : `Nie udało się przywrócić ${skipped} zapisanych obrazów. Oryginalne dane pozostały w lokalnej bazie.`;
            alert(warning);
        }
        this.refresh();
    }
}
