import { waitForArchiveTask } from './archive-output.js';
import HistoryController from './history-controller.js';
import { i18n } from './i18n.js';
import { createProjectArchiveEntries, readProjectArchive } from './project-archive.js';
import ProjectAutosave from './project-autosave.js';
import { createPresetBlob, readPresetFile } from './project-preset.js';
import ProjectSession from './project-session.js';
import ProjectStore from './project-store.js';
import { PROJECT_LIMITS, PROJECT_SCHEMA_VERSION, validateAutosavedLayout } from './project-validation.js';

const DRAIN_TIMEOUT_MS = 35_000;
const drainError = cause => new Error('Nie udało się bezpiecznie zakończyć operacji projektu.', { cause });
const drainTimeout = () => new Error('Operacje projektu nie zakończyły się w wymaganym czasie.');

async function waitForOperations(tasks, timeoutMs = DRAIN_TIMEOUT_MS) {
    if (tasks.length === 0) return;
    if (timeoutMs <= 0) throw drainTimeout();
    let timer;
    try {
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(drainTimeout()), timeoutMs);
        });
        const results = await Promise.race([Promise.allSettled(tasks), timeout]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw drainError(failure.reason);
    } finally {
        clearTimeout(timer);
    }
}

export default class ProjectController {
    #ready = false;
    #protected = false;
    #replacing = false;
    #loading = null;
    #restoring = null;
    #operations = new Set();
    #operationFailure = null;

    constructor({ editor, imageLibrary, exporter }) {
        this.app = document.getElementById('app');
        this.editor = editor;
        this.imageLibrary = imageLibrary;
        this.exporter = exporter;
        const flush = () => this.#flush();
        this.session = new ProjectSession({
            store: ProjectStore,
            onStatusChange: () => this.refreshStatus(),
            beforeRelease: flush,
            beforeSuspend: flush
        });
        this.autosave = new ProjectAutosave({
            store: ProjectStore,
            canSave: () => this.canEdit,
            canWrite: () => this.session.canWrite
        });
        this.history = new HistoryController({
            capture: () => this.#captureHistory(),
            apply: snapshot => this.#restoreHistory(snapshot),
            canEdit: () => this.canChange,
            waitForEdits: () => this.#waitForEdits(),
            onError: error => {
                console.error('Undo/redo failed:', error);
                alert(i18n.t('history_restore_failed'));
            }
        });
        this.#bindActions();
    }

    get ready() { return this.#ready; }
    get autosaveProtected() { return this.#protected; }
    get canImport() { return this.#ready && this.session.isOwner; }
    get canEdit() { return this.canImport && !this.#protected; }
    get canChange() { return this.canEdit && !this.#replacing; }

    async start() {
        ProjectStore.setWriteGuard(this.session);
        this.refreshStatus();
        await this.session.start();
        window.addEventListener('pagehide', () => {
            void this.session.close().finally(() => ProjectStore.close());
        });

        this.#loading = this.#load();
        await this.#loading;
        this.#ready = true;
        this.refreshStatus();
        this.editor.syncUI();
        this.history.reset();
        this.save();
    }

    async #load() {
        try {
            await this.imageLibrary.restore();
            const { layout, autosaveProtected } = await this.autosave.load();
            this.#protected = autosaveProtected;
            this.editor.initialize(layout);
        } catch (error) {
            this.#protected = true;
            console.error('Błąd przywracania stanu projektu:', error);
        }
    }

    refreshStatus() {
        const { state, isOwner } = this.session;
        if (!['owner', 'releasing', 'suspending'].includes(state)) this.autosave.cancelPendingSave();
        this.editor.onStatusChange({ state, isOwner });
    }

    runEdit(operation) {
        if (!this.canChange) return;
        return this.#trackOperation(() => {
            if (this.canChange) return operation(() => !this.#replacing && this.session.canWrite);
        });
    }

    #trackOperation(operation) {
        const task = Promise.resolve().then(operation);
        this.#operations.add(task);
        task.then(
            () => this.#operations.delete(task),
            error => {
                this.#operations.delete(task);
                this.#operationFailure ??= drainError(error);
            }
        );
        return task;
    }

    async #drainOperations() {
        const deadline = Date.now() + DRAIN_TIMEOUT_MS;
        while (!this.#operationFailure && this.#operations.size > 0) {
            await waitForOperations([...this.#operations], deadline - Date.now());
        }
        if (this.#operationFailure) {
            const error = this.#operationFailure;
            this.#operationFailure = null;
            throw error;
        }
    }

    async #waitForEdits() {
        await this.#drainOperations();
        if (this.#restoring) await this.#restoring;
    }

    #captureAutosave() {
        return this.autosave.stamp(this.editor.captureLayout());
    }

    save() {
        if (!this.canChange) return;
        this.editor.prepareSave();
        const layout = this.#captureAutosave();
        this.history.record(this.#captureHistory(layout));
        this.autosave.schedule(layout);
    }

    async #flush() {
        await this.#drainOperations();
        if (this.#loading && !this.#ready) await this.#loading;
        if (this.#protected) return !this.#replacing;
        if (this.#restoring) await this.#restoring.catch(() => {});
        if (!this.session.canWrite || this.#replacing) return false;
        this.autosave.cancelPendingSave();
        await this.autosave.save(this.#captureAutosave());
        return true;
    }

    #captureHistory(layout = this.editor.captureLayout()) {
        return { layout, images: this.imageLibrary.captureTransforms() };
    }

    async #restoreHistory(snapshot) {
        if (!this.canChange) throw new Error('Project is not editable.');
        this.autosave.cancelPendingSave();
        const previousInert = this.app.inert;
        const focusedElement = document.activeElement;
        const layout = this.autosave.stamp(snapshot.layout);
        const task = (async () => {
            this.app.inert = true;
            this.app.setAttribute('aria-busy', 'true');
            try {
                await ProjectStore.saveHistoryState(layout, snapshot.images);
                this.imageLibrary.applyTransforms(snapshot.images);
                this.editor.applyLayout(layout);
                this.autosave.writeBackup(layout, { committed: true });
            } finally {
                this.app.inert = previousInert;
                this.app.removeAttribute('aria-busy');
                if (focusedElement?.isConnected && !focusedElement.disabled) focusedElement.focus({ preventScroll: true });
            }
        })();
        this.#restoring = task;
        try { await task; }
        finally { if (this.#restoring === task) this.#restoring = null; }
    }

    #bindActions() {
        const archiveInput = document.getElementById('project-file-input');
        document.getElementById('btn-save-project').addEventListener('click', () => this.#saveArchive());
        document.getElementById('btn-load-project').addEventListener('click', () => {
            if (this.canImport && !this.#replacing) archiveInput.click();
        });
        archiveInput.addEventListener('change', () => {
            const file = archiveInput.files[0];
            archiveInput.value = '';
            if (file) this.#loadArchive(file);
        });

        const presetInput = document.getElementById('preset-file-input');
        const loadPresetButton = document.getElementById('btn-load-preset');
        document.getElementById('btn-save-preset').addEventListener('click', () => this.#savePreset());
        loadPresetButton.addEventListener('click', () => {
            if (this.canChange) presetInput.click();
        });
        presetInput.addEventListener('change', () => {
            const file = presetInput.files[0];
            presetInput.value = '';
            if (file) this.#loadPreset(file, loadPresetButton);
        });
        document.getElementById('btn-reset-project').addEventListener('click', () => this.#reset());

        const takeover = document.getElementById('btn-take-over-project');
        takeover.addEventListener('click', async () => {
            if (!this.canEdit && !takeover.disabled && await this.session.takeOver()) window.location.reload();
        });
    }

    #saveArchive() {
        if (this.#protected) return;
        if (this.#replacing) {
            alert(i18n.t('export_busy'));
            return;
        }
        return this.exporter.runExport({
            filename: 'project.hexproj', progress: 'saving_project',
            maxBytes: PROJECT_LIMITS.maxArchiveBytes,
            limitErrorKey: 'project_archive_limit',
            captureSnapshot: signal => this.#captureArchive(signal),
            selectEntries: snapshot => snapshot.entries,
            generate: entry => entry
        });
    }

    async #captureArchive(signal) {
        const surfaces = [...document.querySelectorAll('.app-header, .app-body')];
        const previousInert = surfaces.map(element => element.inert);
        for (const element of surfaces) element.inert = true;
        try {
            await waitForArchiveTask(this.#waitForEdits(), signal);
            const snapshot = await waitForArchiveTask(ProjectStore.getProjectSnapshot(), signal);
            signal.throwIfAborted();
            const layout = !this.canEdit && snapshot.layout
                ? validateAutosavedLayout(snapshot.layout) : this.editor.captureLayout();
            const entries = await waitForArchiveTask(createProjectArchiveEntries(snapshot.images, layout, { signal }), signal);
            return { entries, dispose() {} };
        } finally {
            surfaces.forEach((element, index) => { element.inert = previousInert[index]; });
        }
    }

    async #loadArchive(file) {
        if (!this.canImport || this.#replacing) return;
        this.#replacing = true;
        try {
            const { images, layout } = await readProjectArchive(file);
            await this.#waitForEdits();
            if (this.#protected && !confirm(i18n.t('confirm_replace_protected_autosave'))) {
                this.#replacing = false;
                return;
            }
            this.autosave.cancelPendingSave();
            const committed = this.autosave.stamp({ ...layout, layoutVersion: PROJECT_SCHEMA_VERSION });
            await ProjectStore.replaceProject(images, committed);
            this.autosave.writeBackup(committed, { replaced: true });
        } catch (error) {
            this.#replacing = false;
            console.error('Błąd wczytywania projektu:', error);
            alert(i18n.locale === 'en'
                ? 'The project could not be loaded. Check that the file is valid and try again.'
                : 'Nie udało się wczytać projektu. Sprawdź plik i spróbuj ponownie.');
            return;
        }
        window.location.reload();
    }

    async #savePreset() {
        if (!this.#ready || this.#protected || this.#replacing) return;
        try {
            const saved = this.canEdit ? null : await ProjectStore.getLayout();
            const layout = saved ? validateAutosavedLayout(saved) : this.editor.captureLayout();
            window.saveAs(createPresetBlob(layout), 'layout.hexpreset');
        } catch (error) {
            console.error(error);
            alert(i18n.t('preset_save_error'));
        }
    }

    async #loadPreset(file, button) {
        if (!this.canChange) return;
        this.#replacing = true;
        const previousInert = this.app.inert;
        this.app.inert = true;
        let previousSnapshot;
        try {
            const preset = await readPresetFile(file);
            if (!confirm(i18n.t('confirm_load_preset')) || !this.canEdit) return;
            await this.#waitForEdits();
            const before = this.#captureHistory();
            const layout = this.autosave.stamp({ ...preset, layoutVersion: PROJECT_SCHEMA_VERSION });
            await ProjectStore.saveLayout(layout);
            this.autosave.cancelPendingSave();
            this.editor.applyLayout(layout);
            this.autosave.writeBackup(layout, { committed: true });
            previousSnapshot = before;
            this.editor.centerViews();
        } catch (error) {
            console.error(error);
            alert(i18n.t('preset_load_error'));
        } finally {
            this.#replacing = false;
            if (previousSnapshot) {
                this.history.record(previousSnapshot, { separate: true });
                this.history.record(this.#captureHistory(), { separate: true });
            }
            this.app.inert = previousInert;
            if (!button.disabled) button.focus({ preventScroll: true });
        }
    }

    async #reset() {
        if (!this.canChange || !confirm(i18n.t('confirm_reset'))) return;
        this.#replacing = true;
        const precedingOperations = [...this.#operations];
        const previousInert = this.app.inert;
        this.app.inert = true;
        try {
            const completed = await this.#trackOperation(async () => {
                try {
                    await waitForOperations(precedingOperations);
                    if (!this.canEdit) return false;
                    this.autosave.cancelPendingSave();
                    if (!await this.#clearStorage()) return false;
                    this.imageLibrary.clear();
                    this.editor.resetLayout();
                    this.autosave.clearBackup();
                    this.history.reset();
                    return true;
                } finally {
                    this.app.inert = previousInert;
                    this.#replacing = false;
                }
            });
            if (completed) this.save();
        } catch (error) {
            console.error('Nie udało się bezpiecznie zresetować projektu.', error);
            alert(i18n.locale === 'en'
                ? 'The project could not be reset while another operation was still running.'
                : 'Nie udało się zresetować projektu, ponieważ inna operacja nie zakończyła się poprawnie.');
        }
    }

    async #clearStorage() {
        try {
            await ProjectStore.clear();
            return true;
        } catch (error) {
            console.error('Nie udało się wyczyścić lokalnej bazy projektu.', error);
            alert(i18n.locale === 'en' ? 'The project could not be cleared because local storage failed.'
                : 'Nie udało się wyczyścić projektu z powodu błędu lokalnej bazy.');
            return false;
        }
    }
}
