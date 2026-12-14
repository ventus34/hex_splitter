import { i18n } from './i18n.js';
import { loadImageBlob } from './image-processor.js';
import ProjectStore from './project-store.js';
import { parseBoundedNumber, PROJECT_LIMITS } from './project-validation.js';

const ROTATION_INPUTS = '.rotation-number-input, .image-rotation-slider';
const ZOOM_INPUTS = '.zoom-number-input, .image-zoom-slider';
const zoomPercent = image => Math.round((image.zoom ?? 1) * 100);

function bindNumberInputs(inputs, onInput) {
    for (const input of inputs) {
        input.addEventListener('input', () => {
            const min = Number(input.min);
            onInput(parseBoundedNumber(Number.parseInt(input.value, 10), min, min, Number(input.max)));
        });
    }
}

function setInputs(inputs, value) {
    for (const input of inputs) {
        if (input.value !== String(value)) input.value = String(value);
    }
}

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
        this.mainZoomGroup = document.getElementById('single-image-zoom-group');
        this.mainZoomInputs = [
            document.getElementById('single-image-zoom'), document.getElementById('val-single-image-zoom')
        ];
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
        bindNumberInputs(this.mainZoomInputs, value => this.changeZoom(this.processor.activeImageId, value));
        this.previousMode = this.mode;
    }

    get mode() {
        return document.querySelector('input[name="image-mode"]:checked')?.value || 'single';
    }

    get mainScale() {
        return parseBoundedNumber(this.mainZoomInputs[0].value, 100, 20, 500) / 100;
    }

    syncMode() {
        this.previousMode = this.mode;
        const single = this.mode === 'single';
        const image = this.processor.getImage(this.processor.activeImageId);
        this.mainWrapper.classList.toggle('hidden', !single);
        this.mainZoomGroup.classList.toggle('hidden', !single || !image);
        if (single && image) setInputs(this.mainZoomInputs, zoomPercent(image));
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

    setMainScale(scale) {
        const [slider, number] = this.mainZoomInputs;
        slider.value = String(Math.round(scale * 100));
        number.value = slider.value;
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
        this.setMainScale(1);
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
        for (const label of item.querySelectorAll('[data-i18n]')) label.textContent = i18n.t(label.dataset.i18n);
        updateResolution(item, image);

        const rotation = item.querySelectorAll(ROTATION_INPUTS);
        const zoom = item.querySelectorAll(ZOOM_INPUTS);
        setInputs(rotation, image.rotation ?? 0);
        setInputs(zoom, zoomPercent(image));
        bindNumberInputs(rotation, angle => this.changeRotation(image, item, rotation, angle));
        bindNumberInputs(zoom, value => this.changeZoom(image.id, value, zoom));

        item.querySelector('.btn-remove-image').addEventListener('click', event => {
            event.stopPropagation();
            this.removeImage(image.id, item);
        });
        const controls = item.querySelector('.image-item-control');
        controls.addEventListener('mouseenter', () => { item.draggable = false; });
        controls.addEventListener('mouseleave', () => { item.draggable = this.canEdit(); });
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

    changeRotation(image, item, inputs, angle) {
        return this.runEdit(async () => {
            if (!this.processor.getImage(image.id)) return;
            const previous = image.rotation ?? 0;
            if (this.grid.hasLockedCells(image.id)) {
                setInputs(inputs, previous);
                alert(i18n.t('edit_locked'));
                return;
            }
            setInputs(inputs, angle);
            try {
                this.processor.rotateImage(image.id, angle);
                await ProjectStore.updateRotation(image.id, angle);
            } catch (error) {
                this.processor.rotateImage(image.id, previous);
                setInputs(inputs, previous);
                console.error('Nie udało się zapisać obrotu obrazu.', error);
                return;
            }
            updateResolution(item, image);
            this.remapImage(image);
            this.onChange();
        });
    }

    changeZoom(id, percent, inputs = this.mainZoomInputs) {
        return this.runEdit(async () => {
            const image = this.processor.getImage(id);
            if (!image) return;
            if (this.grid.hasLockedCells(id)) {
                setInputs(inputs, zoomPercent(image));
                alert(i18n.t('edit_locked'));
                return;
            }
            setInputs(inputs, percent);
            const zoom = percent / 100;
            try {
                await ProjectStore.updateZoom(id, zoom);
            } catch (error) {
                setInputs(inputs, zoomPercent(image));
                console.error('Nie udało się zapisać powiększenia obrazu.', error);
                return;
            }
            image.zoom = zoom;
            const card = this.list.querySelector(`.image-item[data-id="${CSS.escape(id)}"]`);
            if (card) setInputs(card.querySelectorAll(ZOOM_INPUTS), percent);
            if (this.mode === 'single' && id === this.processor.activeImageId) {
                setInputs(this.mainZoomInputs, percent);
                this.grid.config.singleImageScale = zoom;
            }
            this.remapImage(image, zoom);
            this.onChange();
        });
    }

    remapImage(image, zoom) {
        switch (this.mode) {
            case 'single':
                if (this.processor.activeImageId === image.id) this.processor.recalculateSingleImageMapping(this.grid);
                break;
            case 'multi':
                for (const cell of this.grid.getAllCells()) {
                    if (cell.imageId === image.id) this.processor.calculateCellCoverCrop(cell, image, this.grid);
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

    applyTransforms(transforms) {
        for (const { id, rotation, zoom } of transforms) {
            const image = this.processor.getImage(id);
            if (!image) continue;
            if ((image.rotation ?? 0) !== rotation) this.processor.rotateImage(id, rotation);
            image.zoom = zoom;
            const item = this.list.querySelector(`.image-item[data-id="${CSS.escape(id)}"]`);
            if (!item) continue;
            setInputs(item.querySelectorAll(ROTATION_INPUTS), image.rotation ?? 0);
            setInputs(item.querySelectorAll(ZOOM_INPUTS), zoomPercent(image));
            updateResolution(item, image);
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
