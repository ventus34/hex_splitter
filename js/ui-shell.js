import { i18n } from './i18n.js';

const STORAGE_LEFT = 'hexsplitter_left_collapsed';
const STORAGE_RIGHT = 'hexsplitter_right_collapsed';

const MODE_DESC_KEYS = {
    single: 'single_image_desc',
    multi: 'multi_image_desc',
    span: 'span_image_desc'
};

function readBool(key) {
    try {
        return localStorage.getItem(key) === 'true';
    } catch {
        return false;
    }
}

function writeBool(key, value) {
    try {
        localStorage.setItem(key, String(Boolean(value)));
    } catch {
        // Ignore storage errors in restricted contexts.
    }
}

export default class UIShell {
    constructor({ planner, preview, imageLibrary, onInspectorChange } = {}) {
        this.planner = planner;
        this.preview = preview;
        this.imageLibrary = imageLibrary;
        this.onInspectorChange = onInspectorChange;

        this.app = document.getElementById('app');
        this.plannerTab = document.getElementById('tab-planner');
        this.projectMenu = document.getElementById('project-menu');
        this.leftToggle = document.getElementById('btn-toggle-left-panel');
        this.rightToggle = document.getElementById('btn-toggle-right-panel');
        this.inspectorTabs = [...document.querySelectorAll('[data-inspector-tab]')];
        this.inspectorPanels = [...document.querySelectorAll('[data-inspector-panel]')];
        this.exportWarningDot = document.getElementById('export-tab-warning-dot');
        this.modeHint = document.getElementById('image-mode-hint');

        this.activeInspectorTab = 'design';
        this.leftCollapsed = readBool(STORAGE_LEFT);
        this.rightCollapsed = readBool(STORAGE_RIGHT);

        this.#bindProjectMenu();
        this.#bindSidebars();
        this.#bindInspectorTabs();
        this.#bindShortcuts();
        this.#bindImageModeHint();
        this.#bindPreviewZoom();

        this.#applySidebarState();
        this.setInspectorTab('design');
        this.syncPlannerMode(this.planner?.interactionMode || 'grid');
        this.syncImageModeHint();
    }

    #bindProjectMenu() {
        const menu = this.projectMenu;
        if (!menu) return;
        const summary = menu.querySelector('summary');

        document.addEventListener('click', event => {
            if (menu.open && !menu.contains(event.target)) {
                menu.open = false;
            }
        });

        menu.addEventListener('keydown', event => {
            if (event.key === 'Escape' && menu.open) {
                event.preventDefault();
                menu.open = false;
                summary?.focus({ preventScroll: true });
            }
        });

        menu.querySelector('.header-menu-dropdown')?.addEventListener('click', event => {
            if (event.target.closest('button')) {
                menu.open = false;
            }
        });
    }

    #bindSidebars() {
        this.leftToggle?.addEventListener('click', () => {
            this.setLeftCollapsed(!this.leftCollapsed);
        });
        this.rightToggle?.addEventListener('click', () => {
            this.setRightCollapsed(!this.rightCollapsed);
        });
    }

    #applySidebarState() {
        this.app?.classList.toggle('left-collapsed', this.leftCollapsed);
        this.app?.classList.toggle('right-collapsed', this.rightCollapsed);
        this.leftToggle?.setAttribute('aria-expanded', String(!this.leftCollapsed));
        this.rightToggle?.setAttribute('aria-expanded', String(!this.rightCollapsed));
    }

    #resizeViews() {
        requestAnimationFrame(() => {
            this.planner?.resize();
            this.preview?.resize();
        });
    }

    setLeftCollapsed(collapsed) {
        this.leftCollapsed = Boolean(collapsed);
        writeBool(STORAGE_LEFT, this.leftCollapsed);
        this.#applySidebarState();
        this.#resizeViews();
    }

    setRightCollapsed(collapsed) {
        this.rightCollapsed = Boolean(collapsed);
        writeBool(STORAGE_RIGHT, this.rightCollapsed);
        this.#applySidebarState();
        this.#resizeViews();
    }

    setMainTab(tabId) {
        if (this.app) this.app.dataset.activeTab = tabId;
        this.#resizeViews();
    }

    setInspectorTab(tab, { expand = false } = {}) {
        if (!this.inspectorPanels.some(panel => panel.dataset.inspectorPanel === tab)) return;
        this.activeInspectorTab = tab;
        for (const button of this.inspectorTabs) {
            const active = button.dataset.inspectorTab === tab;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
        }
        for (const panel of this.inspectorPanels) {
            panel.hidden = panel.dataset.inspectorPanel !== tab;
        }
        if (expand && this.rightCollapsed) {
            this.setRightCollapsed(false);
        }
        this.onInspectorChange?.(tab);
    }

    #bindInspectorTabs() {
        for (const button of this.inspectorTabs) {
            button.addEventListener('click', () => {
                this.setInspectorTab(button.dataset.inspectorTab, { expand: true });
            });
        }
    }

    syncPlannerMode(mode) {
        if (this.plannerTab) this.plannerTab.dataset.plannerMode = mode;
        if (mode === 'groups') {
            this.setInspectorTab('panels', { expand: true });
        } else if (this.activeInspectorTab === 'panels') {
            this.setInspectorTab('design');
        }
    }

    #bindShortcuts() {
        document.getElementById('btn-open-export')?.addEventListener('click', () => {
            if (this.app?.dataset.activeTab === 'tab-instructions') {
                document.querySelector('.tab-btn[data-tab="tab-planner"]')?.click();
            }
            this.setInspectorTab('export', { expand: true });
        });

        for (const id of ['btn-multiselect', 'btn-selection-actions']) {
            document.getElementById(id)?.addEventListener('click', () => {
                this.setInspectorTab('design', { expand: true });
            }, { capture: true });
        }
    }

    #bindImageModeHint() {
        for (const radio of document.querySelectorAll('input[name="image-mode"]')) {
            radio.addEventListener('change', () => this.syncImageModeHint());
        }
        document.addEventListener('languagechange', () => this.syncImageModeHint());
    }

    syncImageModeHint() {
        if (!this.modeHint) return;
        const mode = document.querySelector('input[name="image-mode"]:checked')?.value || 'single';
        const key = MODE_DESC_KEYS[mode] || MODE_DESC_KEYS.single;
        this.modeHint.dataset.i18n = key;
        this.modeHint.textContent = i18n.t(key);
    }

    syncBedWarning(exceeds) {
        const hasWarning = Boolean(exceeds);
        if (this.exportWarningDot) this.exportWarningDot.hidden = !hasWarning;
        const exportTab = this.inspectorTabs.find(tab => tab.dataset.inspectorTab === 'export');
        exportTab?.classList.toggle('has-warning', hasWarning);
    }

    #bindPreviewZoom() {
        const zoomPreview = factor => {
            if (!this.preview) return;
            this.preview.zoom = Math.max(0.005, Math.min(4, this.preview.zoom * factor));
            this.preview.scheduleRender();
        };
        document.getElementById('btn-preview-zoom-in')?.addEventListener('click', () => zoomPreview(1.15));
        document.getElementById('btn-preview-zoom-out')?.addEventListener('click', () => zoomPreview(1 / 1.15));
        document.getElementById('btn-preview-zoom-fit')?.addEventListener('click', () => this.preview?.centerGrid());
    }
}
