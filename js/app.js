import GridEditor from './grid-editor.js';
import AssemblyGuide from './assembly-guide.js';
import GridManager from './grid-manager.js';
import ImageProcessor from './image-processor.js';
import ImageLibrary from './image-library.js';
import WallPlanner from './wall-planner.js';
import PlannerPhotoEditor from './planner-photo-editor.js';
import PreviewRenderer from './preview-renderer.js';
import ExportManager from './export-manager.js';
import { i18n } from './i18n.js';
import PanelController from './panel-controller.js';
import { defaultPanelExport, reconcilePanelGroups } from './panel-groups.js';
import LayoutControls, { applyLayoutFields, captureCellLayout, GEOMETRY_FIELDS } from './project-layout.js';
import ProjectController from './project-controller.js';
import PrintReport from './print-report.js';
import SelectionEditor from './selection-editor.js';
import PrintPlanningController from './print-planning-controller.js';
import MountTemplate from './mount-template.js';
import FrameWorkshop from './frame-workshop.js';
import UIShell from './ui-shell.js';

document.addEventListener('DOMContentLoaded', async () => {
    const gridManager = new GridManager();
    const imageProcessor = new ImageProcessor();
    const planner = new WallPlanner('planner-canvas', gridManager, imageProcessor);
    const preview = new PreviewRenderer('preview-canvas', gridManager, imageProcessor);
    const exporter = new ExportManager(gridManager, imageProcessor);
    const guide = new AssemblyGuide(gridManager, imageProcessor);
    document.getElementById('btn-cancel-export')?.addEventListener('click', () => exporter.cancel());

    // Expose for testing
    window.gridManager = gridManager;
    window.imageProcessor = imageProcessor;
    window.planner = planner;
    window.preview = preview;

    const selectLang = document.getElementById('select-lang');
    selectLang.value = i18n.locale;
    selectLang.addEventListener('change', () => i18n.setLocale(selectLang.value));
    i18n.translatePage();

    const layoutControls = new LayoutControls();
    let project;
    const canChangeProject = () => project?.canChange ?? false;
    const saveProjectState = () => project.save();
    function savePhotoChange() {
        renderViews();
        saveProjectState();
    }

    const imageLibrary = new ImageLibrary({
        grid: gridManager,
        imageProcessor,
        canEdit: canChangeProject,
        runEdit: operation => project.runEdit(operation),
        onChange: savePhotoChange,
        onModeChange: () => { photoEditor.close(); updateStatusText(); },
        onCardAdded: applyReadOnlyControls
    });
    const photoEditor = new PlannerPhotoEditor({
        planner, library: imageLibrary, canEdit: canChangeProject, onChange: savePhotoChange
    });
    planner.photoEditor = photoEditor;
    const uiShell = new UIShell({ planner, preview, imageLibrary });
    const panelController = new PanelController({
        gridManager, planner, exporter,
        onChange: saveProjectState,
        canEdit: canChangeProject,
        onModeChange: mode => uiShell.syncPlannerMode(mode)
    });
    window.panelController = panelController;
    const gridEditor = new GridEditor({
        grid: gridManager, planner,
        canEdit: canChangeProject,
        onChange: ({ topology, remapImages }) => {
            if (topology || remapImages) {
                refreshImageMapping();
                gridEditor.refresh();
            }
            refreshGridViews();
            saveProjectState();
        },
        onDownloadHex: cell => exporter.exportSingleHex(cell)
    });
    const printReport = new PrintReport({
        grid: gridManager, processor: imageProcessor, planner,
        navigate: ({ key, group }) => {
            document.querySelector('[data-tab="tab-planner"]').click();
            const panel = gridManager.panelExport.groups.find(item => item.id === group);
            if (panel && canChangeProject()) {
                panelController.edit(group);
                planner.revealCell(gridManager.getCell(panel.cells[0].q, panel.cells[0].r));
                return;
            }
            const cell = panel ? gridManager.getCell(panel.cells[0].q, panel.cells[0].r) : gridManager.cells.get(key);
            panelController.setMode('grid');
            gridEditor.setSelection(cell, { focusCanvas: true });
            if (cell) planner.revealCell(cell);
        }
    });
    planner.canvas.addEventListener('tilefocus', () => {
        if (printReport.qualityToggle.checked) printReport.refresh();
    });
    const selection = new SelectionEditor({
        grid: gridManager, planner, library: imageLibrary, canEdit: canChangeProject,
        setGridMode: () => { panelController.setMode('grid'); updateStatusText(); },
        onCommit: result => {
            if (result.remap) refreshImageMapping();
            if (result.coordinates?.length) gridEditor.setSelection(gridManager.getCell(result.coordinates[0].q, result.coordinates[0].r));
            else gridEditor.refresh();
            refreshGridViews();
            saveProjectState();
        }
    });
    const printPlanning = new PrintPlanningController({
        grid: gridManager, selection, canEdit: canChangeProject,
        applyFit: (fit, starter) => {
            const { grid } = layoutControls.inputs;
            grid.hexSize.value = String(fit.hexSize);
            grid.gap.value = String(fit.gap);
            if (starter) {
                grid.columns.value = String(fit.columns);
                grid.rows.value = String(fit.rows);
                grid.orientation.value = fit.orientation;
                layoutControls.syncFrameWidth();
                resetGridFromInputs();
                syncProjectUI();
                saveProjectState();
            } else {
                handleGridConfigChange({ target: grid.hexSize });
            }
            centerViews();
        },
        applyGroups: state => {
            gridManager.panelExport = state;
            panelController.resetSelection();
            renderViews();
            saveProjectState();
        }
    });
    new MountTemplate(gridManager);
    const frameWorkshop = new FrameWorkshop({
        grid: gridManager, planner, exporter, canEdit: canChangeProject,
        applyClearance: amount => {
            const input = layoutControls.inputs.frame.clearance;
            input.value = String(amount);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    });

    function readConfig() {
        return layoutControls.readConfig(gridManager.config);
    }

    function buildProjectLayout() {
        return layoutControls.capture(gridManager, {
            imageMode: imageLibrary.mode,
            activeImageId: imageProcessor.activeImageId
        });
    }

    function resetGridFromInputs() {
        gridManager.panelExport.groups = [];
        gridManager.seedGrid({ ...readConfig(), ...layoutControls.readStarterSize() });
        layoutControls.geometryWarning.hidden = true;
        gridEditor.setSelection(null);
        selection.clear();
        panelController.resetSelection();
        panelController.setMode('grid');
        updateStatusText();
        refreshImageMapping();
        refreshGridViews();
        planner.centerGrid();
    }

    document.getElementById('btn-create-grid').addEventListener('click', () => {
        if (!canChangeProject()) return;
        if (gridManager.cells.size && !confirm(i18n.t('confirm_replace_grid'))) return;
        resetGridFromInputs();
        saveProjectState();
    });

    function prepareSave() {
        const removedPanels = reconcilePanelGroups(gridManager.panelExport, gridManager);
        panelController.refresh();
        if (removedPanels) panelController.notifyRemoved(removedPanels);
        guide.invalidate();
        printReport.refresh();
        selection.onChange();
        printPlanning.onChange();
        frameWorkshop.update();
    }

    function refreshImageMapping({ orientationChanged = false } = {}) {
        const mode = imageLibrary.mode;
        if (mode === 'single') imageProcessor.recalculateSingleImageMapping(gridManager);
        else if (mode === 'multi' && orientationChanged) imageProcessor.recalculateMultiImageMapping(gridManager);
        else if (mode === 'span') imageProcessor.recalculateSpanImageMapping(gridManager, undefined, undefined, orientationChanged);
    }

    function renderViews() {
        planner.scheduleRender();
        preview.scheduleRender();
    }

    function refreshGridViews() {
        layoutControls.syncBedWarning(gridManager);
        uiShell.syncBedWarning(!document.getElementById('bed-warning-message')?.classList.contains('hidden'));
        renderViews();
        printReport.refresh();
    }

    function handleGridConfigChange(event) {
        const previous = gridManager.config;
        const selected = planner.getSelectedCell();
        layoutControls.syncFrameWidth();
        layoutControls.syncOptionLabels();
        if (!gridManager.updateConfig(readConfig())) {
            layoutControls.rejectGeometry(previous, event.target);
            layoutControls.geometryWarning.dataset.i18n = gridManager.hasLockedCells() ? 'edit_geometry_locked' : 'grid_geometry_invalid';
            layoutControls.geometryWarning.textContent = i18n.t(layoutControls.geometryWarning.dataset.i18n);
            return;
        }
        layoutControls.geometryWarning.hidden = true;
        const current = gridManager.config;
        const orientationChanged = previous.orientation !== current.orientation;
        if (GEOMETRY_FIELDS.some(field => previous[field] !== current[field])) {
            refreshImageMapping({ orientationChanged });
        }
        if (orientationChanged) {
            layoutControls.syncStaggerLabels();
            panelController.resetSelection();
            selection.remapOrientation(previous.orientation);
            const remapped = selected && gridManager.getAllCells().find(cell => cell.label === selected.label);
            gridEditor.setSelection(remapped);
        } else {
            gridEditor.refresh();
        }
        layoutControls.syncDimensionLabels(current);
        refreshGridViews();
        saveProjectState();
    }

    layoutControls.bind({
        getHexSize: () => gridManager.config.hexSize,
        onGridConfig: handleGridConfigChange,
        onPrintConfig: () => {
            layoutControls.syncFrameWidth();
            layoutControls.syncOptionLabels();
            const config = readConfig();
            for (const field of GEOMETRY_FIELDS) config[field] = gridManager.config[field];
            gridManager.updateConfig(config);
            refreshGridViews();
            saveProjectState();
        },
        onPreview: () => {
            Object.assign(preview.options, layoutControls.readPreviewOptions());
            preview.scheduleRender();
            saveProjectState();
        }
    });
    function updateStatusText() {
        const mode = planner.interactionMode;
        const key = mode === 'image' ? `status_image_mode_${imageLibrary.mode}` : `status_${mode}_mode`;
        document.getElementById('canvas-status-text').textContent = i18n.t(key);
    }

    const canvasViews = { 'tab-planner': planner, 'tab-preview': preview };
    const getActiveTab = () => document.querySelector('.tab-btn.active').dataset.tab;
    const tabButtons = document.querySelectorAll('.tab-btn');
    const tabContents = document.querySelectorAll('.tab-content');
    for (const button of tabButtons) {
        button.addEventListener('click', () => {
            for (const tab of tabButtons) tab.classList.toggle('active', tab === button);
            const id = button.dataset.tab;
            if (id !== 'tab-planner') photoEditor.close();
            for (const content of tabContents) content.classList.toggle('hidden', content.id !== id);
            uiShell.setMainTab(id);
            const activeView = canvasViews[id];
            if (activeView) {
                activeView.resize();
                activeView.centerGrid();
            } else if (id === 'tab-instructions') {
                guide.refresh();
            }
        });
    }
    uiShell.setMainTab(getActiveTab());

    function zoomBy(factor) {
        const activeView = canvasViews[getActiveTab()];
        if (!activeView) return;
        if (activeView === planner) planner.fitView = false;
        activeView.zoom = Math.max(0.005, Math.min(4, activeView.zoom * factor));
        activeView.scheduleRender();
    }

    document.getElementById('btn-zoom-in').addEventListener('click', () => zoomBy(1.15));
    document.getElementById('btn-zoom-out').addEventListener('click', () => zoomBy(1 / 1.15));
    document.getElementById('btn-zoom-fit').addEventListener('click', () => canvasViews[getActiveTab()]?.centerGrid());
    window.addEventListener('resize', () => canvasViews[getActiveTab()]?.resize());
    for (const mode of ['grid', 'image', 'groups']) {
        document.getElementById(`btn-mode-${mode}`).addEventListener('click', updateStatusText);
    }

    function resetProjectLayout() {
        gridManager.panelExport = defaultPanelExport();
        gridManager.config.singleImageOffsetX = 0;
        gridManager.config.singleImageOffsetY = 0;
        const { showGaps, showLabels, background } = layoutControls.readPreviewOptions();
        applyLayoutFields({ imageMode: imageLibrary.mode, previewOptions: { showGaps, showLabels, background } });
        layoutControls.syncFrameWidth();
        resetGridFromInputs();
        syncProjectUI();
    }

    document.getElementById('btn-export-hexes').addEventListener('click', () => exporter.exportHexesZip());
    document.getElementById('btn-export-frame-stl').addEventListener('click', () => exporter.exportFrameSTL());
    document.getElementById('btn-export-frame-grouped').addEventListener('click', () => exporter.exportFrameSTL({ grouped: true }));
    document.getElementById('btn-export-frame-3mf').addEventListener('click', () => exporter.exportFrameSTL({ threeMF: true }));
    document.getElementById('btn-print-instructions').addEventListener('click', () => guide.print());
    document.addEventListener('exportcomplete', renderViews);

    function syncProjectUI() {
        layoutControls.geometryWarning.hidden = true;
        layoutControls.syncFrameWidth();
        layoutControls.syncOptionLabels();
        layoutControls.syncStaggerLabels();
        layoutControls.syncDimensionLabels(gridManager.config);
        Object.assign(preview.options, layoutControls.readPreviewOptions());
        imageLibrary.refresh();
        uiShell.syncImageModeHint();
        updateStatusText();
        if (!project.canEdit) applyReadOnlyControls();
    }

    function applyProjectLayout(layout) {
        photoEditor.close();
        applyLayoutFields(layout);
        gridManager.config.singleImageOffsetX = layout.grid?.singleImageOffsetX ?? 0;
        gridManager.config.singleImageOffsetY = layout.grid?.singleImageOffsetY ?? 0;
        gridManager.config.singleImageScale = layout.grid?.singleImageScale ?? 1;
        imageProcessor.activeImageId = imageProcessor.getImage(layout.activeImageId) ? layout.activeImageId : null;
        gridManager.config = { ...gridManager.config, ...readConfig(),
            columns: layout.grid.columns, rows: layout.grid.rows, topology: 'explicit', halfHexes: false };
        gridManager.restoreCells(layout.cells.map(cell =>
            captureCellLayout(cell, Boolean(imageProcessor.getImage(cell.imageId)))
        ));
        gridManager.cornerSeams = structuredClone(layout.cornerSeams ?? []);
        if (imageLibrary.mode === 'single' && imageProcessor.activeImageId &&
            !gridManager.getActiveCells().some(cell => cell.imageId)) {
            imageProcessor.recalculateSingleImageMapping(gridManager);
        }
        gridManager.panelExport = structuredClone(layout.panelExport ?? defaultPanelExport());
        panelController.resetSelection();
        panelController.refresh();
        gridEditor.setSelection(null);
        selection.clear();
        syncProjectUI();
        refreshGridViews();
        guide.invalidate();
        printPlanning.onChange();
        frameWorkshop.update();
    }

    function centerViews() {
        planner.centerGrid();
        preview.centerGrid();
    }

    function initializeProjectLayout(layout) {
        if (layout) applyProjectLayout(layout);
        else {
            resetGridFromInputs();
            syncProjectUI();
        }
        gridManager.checkBedSizeFit();
        layoutControls.syncBedWarning(gridManager);
        uiShell.syncBedWarning(!document.getElementById('bed-warning-message')?.classList.contains('hidden'));
        printPlanning.onChange();
        planner.resize();
        preview.resize();
        centerViews();
    }

    const sessionDisabledState = new WeakMap();
    const viewOnlyActions = new Set([
        'btn-save-project', 'btn-save-preset', 'btn-zoom-in', 'btn-zoom-out', 'btn-zoom-fit',
        'btn-preview-zoom-in', 'btn-preview-zoom-out', 'btn-preview-zoom-fit',
        'btn-toggle-left-panel', 'btn-toggle-right-panel', 'btn-open-export',
        'btn-export-hexes', 'btn-export-frame-stl', 'btn-print-instructions', 'btn-cancel-export', 'chk-quality-overlay',
        'btn-mount-template', 'btn-mount-template-print', 'mount-template-paper', 'mount-template-first',
        'mount-template-last', 'btn-frame-workshop',
        'frame-workshop-part', 'frame-workshop-kind', 'frame-workshop-clearance', 'btn-frame-model-top',
        'btn-frame-model-bottom', 'btn-frame-model-in', 'btn-frame-model-out', 'btn-frame-model-reset',
        'frame-bridge-width', 'frame-accessory-height',
    ]);
    function isViewOnlyControl(element) {
        return element.id === 'select-lang' || element.id === 'btn-take-over-project' ||
            element.hasAttribute('data-close') || element.hasAttribute('data-inspector-tab') ||
            element.classList.contains('tab-btn') || element.classList.contains('print-jump') ||
            viewOnlyActions.has(element.id) || element.id.startsWith('btn-export-');
    }

    function applyReadOnlyControls() {
        const readOnly = !project.canEdit;
        if (readOnly) photoEditor.close();
        document.querySelectorAll('button, input, select, textarea').forEach(element => {
            const protectedExport = project.autosaveProtected && ['btn-save-project', 'btn-save-preset'].includes(element.id);
            const recoveryImport = project.autosaveProtected && project.canImport &&
                ['btn-load-project', 'project-file-input'].includes(element.id);
            const disable = protectedExport || (readOnly && !recoveryImport && !isViewOnlyControl(element));
            if (disable) {
                if (!sessionDisabledState.has(element)) sessionDisabledState.set(element, element.disabled);
                element.disabled = true;
            } else if (sessionDisabledState.has(element)) {
                element.disabled = sessionDisabledState.get(element);
                sessionDisabledState.delete(element);
            }
        });

        const plannerCanvas = document.getElementById('planner-canvas');
        if (plannerCanvas) {
            if (readOnly) {
                if (plannerCanvas.dataset.sessionPointerEvents === undefined) {
                    plannerCanvas.dataset.sessionPointerEvents = plannerCanvas.style.pointerEvents;
                    plannerCanvas.dataset.sessionTabIndex = String(plannerCanvas.tabIndex);
                }
                plannerCanvas.style.pointerEvents = 'none';
                plannerCanvas.tabIndex = -1;
            } else if (plannerCanvas.dataset.sessionPointerEvents !== undefined) {
                plannerCanvas.style.pointerEvents = plannerCanvas.dataset.sessionPointerEvents;
                plannerCanvas.tabIndex = Number(plannerCanvas.dataset.sessionTabIndex);
                delete plannerCanvas.dataset.sessionPointerEvents;
                delete plannerCanvas.dataset.sessionTabIndex;
            }
        }
        imageLibrary.setReadOnly(readOnly);
        if (!readOnly && gridEditor.selected) gridEditor.updateDraft();
    }

    function renderProjectSessionStatus(status) {
        const banner = document.getElementById('project-session-banner');
        const message = document.getElementById('project-session-message');
        const takeOverButton = document.getElementById('btn-take-over-project');
        const ownsEditing = project.canEdit;
        if (banner) {
            banner.hidden = ownsEditing;
            banner.classList.toggle('hidden', ownsEditing);
        }
        if (message) {
            const waiting = !project.ready || ['starting', 'taking-over', 'suspending', 'suspended', 'releasing'].includes(status.state);
            message.textContent = i18n.t(project.autosaveProtected ? 'project_autosave_protected' :
                waiting ? 'project_session_loading' : 'project_read_only');
        }
        if (takeOverButton) {
            takeOverButton.textContent = i18n.t('take_over_project');
            takeOverButton.hidden = project.autosaveProtected && status.isOwner;
            takeOverButton.disabled = !project.ready || ['starting', 'taking-over', 'unavailable', 'suspending', 'suspended', 'releasing'].includes(status.state);
        }
        panelController.refresh();
        applyReadOnlyControls();
    }

    project = new ProjectController({
        imageLibrary,
        exporter,
        editor: {
            captureLayout: buildProjectLayout,
            applyLayout: applyProjectLayout,
            initialize: initializeProjectLayout,
            resetLayout: resetProjectLayout,
            syncUI: syncProjectUI,
            prepareSave,
            centerViews,
            onStatusChange: renderProjectSessionStatus
        }
    });
    window.projectSession = project.session;
    window.canEditProject = () => project.canEdit;

    document.getElementById('planner-canvas')?.addEventListener('keydown', event => {
        if (!project.canEdit) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }, true);

    document.addEventListener('languagechange', () => {
        imageLibrary.refresh();
        uiShell.syncImageModeHint();
        updateStatusText();
        layoutControls.syncDimensionLabels(gridManager.config);
        project.refreshStatus();
        planner.scheduleRender();
        if (getActiveTab() === 'tab-instructions') guide.invalidate();
    });

    await project.start();
});
