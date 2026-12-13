import { parseBoundedNumber, validateAutosavedLayout } from './project-validation.js';

const BACKUP_KEY = 'hexsplitter_project_layout';
const SAVE_DELAY_MS = 300;
const revisionOf = layout => parseBoundedNumber(layout?.savedAt, 0, 0, Number.MAX_SAFE_INTEGER);

export default class ProjectAutosave {
    #timer = null;
    #lastRevision = 0;
    #durableRevision = 0;

    constructor({ store, canSave, canWrite }) {
        this.store = store;
        this.canSave = canSave;
        this.canWrite = canWrite;
    }

    stamp(layout) {
        this.#lastRevision = Math.max(Date.now(), this.#lastRevision + 1);
        return { ...layout, savedAt: this.#lastRevision };
    }

    cancelPendingSave() {
        clearTimeout(this.#timer);
        this.#timer = null;
    }

    schedule(layout) {
        this.writeBackup(layout);
        this.cancelPendingSave();
        this.#timer = setTimeout(() => {
            this.#timer = null;
            if (this.canSave()) {
                this.save(layout).catch(error => console.error('Nie udało się utrwalić układu projektu.', error));
            }
        }, SAVE_DELAY_MS);
    }

    async save(layout) {
        await this.store.saveLayout(layout);
        this.writeBackup(layout, { committed: true });
    }

    writeBackup(layout, { committed = false, replaced = false } = {}) {
        if (!this.canWrite()) return;
        try {
            const previousRevision = this.#durableRevision;
            if (replaced) this.#durableRevision = layout.savedAt;
            else if (committed) this.#durableRevision = Math.max(previousRevision, layout.savedAt ?? 0);

            const rawBackup = localStorage.getItem(BACKUP_KEY);
            let existing;
            try { existing = JSON.parse(rawBackup || 'null'); } catch { /* Replace an unreadable backup. */ }
            // An earlier transaction may finish after a newer edit was already backed up.
            if (committed && !replaced && existing?.savedAt > layout.savedAt) {
                if (existing.backupBaseSavedAt === previousRevision) {
                    existing.backupBaseSavedAt = this.#durableRevision;
                    localStorage.setItem(BACKUP_KEY, JSON.stringify(existing));
                }
                return;
            }
            localStorage.setItem(BACKUP_KEY, JSON.stringify({ ...layout, backupBaseSavedAt: this.#durableRevision }));
        } catch (error) {
            console.warn('Nie udało się zapisać kopii układu w localStorage.', error);
        }
    }

    clearBackup() {
        localStorage.removeItem(BACKUP_KEY);
    }

    async load() {
        let autosaveProtected = false;
        const databaseLayout = await this.store.getLayout().catch(error => {
            console.error('Nie udało się odczytać układu z lokalnej bazy projektu.', error);
            autosaveProtected = true;
            return null;
        });
        let localLayout = null;
        try {
            localLayout = JSON.parse(localStorage.getItem(BACKUP_KEY) || 'null');
        } catch (error) {
            console.warn('Pominięto niepoprawny układ z localStorage.', error);
            if (!databaseLayout) autosaveProtected = true;
        }

        this.#durableRevision = revisionOf(databaseLayout);
        if (localLayout && databaseLayout) {
            const base = localLayout.backupBaseSavedAt;
            const matchesRevision = typeof base === 'number' &&
                (base === this.#durableRevision || localLayout.savedAt === this.#durableRevision);
            // A pending backup is safe only against the same durable revision.
            if (!matchesRevision) localLayout = null;
        }

        const candidates = [
            { layout: databaseLayout, source: 'IndexedDB' },
            { layout: localLayout, source: 'localStorage' }
        ].filter(candidate => candidate.layout != null);
        candidates.sort((a, b) => revisionOf(b.layout) - revisionOf(a.layout));

        let layout = null;
        for (const candidate of candidates) {
            try {
                const validated = validateAutosavedLayout(candidate.layout);
                layout ??= validated;
            } catch (error) {
                console.warn(`Zachowano nieobsługiwany układ z ${candidate.source}.`, error);
                autosaveProtected = true;
            }
        }
        this.#lastRevision = revisionOf(layout);
        return { layout, autosaveProtected };
    }
}
