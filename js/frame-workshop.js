import FrameGenerator from './frame-generator.js';
import FrameViewer from './frame-viewer.js';
import { clearanceCoupon, clearanceReference, mountingAccessories, SAMPLE_CLEARANCES } from './frame-accessories.js';
import { framePlan } from './print-geometry.js';
import { mm } from './print-report.js';
import { i18n } from './i18n.js';

const byId = id => document.getElementById(id);

export default class FrameWorkshop {
    constructor({ grid, planner, exporter, canEdit, applyClearance }) {
        Object.assign(this, { grid, planner, exporter, canEdit, applyClearance });
        this.dialog = byId('frame-workshop-dialog');
        this.parts = byId('frame-workshop-part');
        this.clearance = byId('frame-workshop-clearance');
        this.viewer = new FrameViewer(byId('frame-model-canvas'));
        byId('btn-frame-workshop').addEventListener('click', () => this.open());
        this.dialog.querySelector('[data-close]').addEventListener('click', () => this.dialog.close());
        this.parts.addEventListener('change', () => this.refresh());
        this.clearance.addEventListener('change', () => this.refresh());
        byId('frame-workshop-kind').addEventListener('change', () => this.refresh());
        byId('btn-frame-model-top').addEventListener('click', () => this.viewer.setView(false));
        byId('btn-frame-model-bottom').addEventListener('click', () => this.viewer.setView(true));
        byId('btn-frame-model-in').addEventListener('click', () => this.viewer.adjustZoom(1.2));
        byId('btn-frame-model-out').addEventListener('click', () => this.viewer.adjustZoom(1 / 1.2));
        byId('btn-frame-model-reset').addEventListener('click', () => { this.viewer.reset(); this.viewer.draw(); });
        byId('btn-frame-apply-clearance').addEventListener('click', () => {
            if (!canEdit()) return;
            applyClearance(Number(this.clearance.value));
            this.refresh();
        });
        byId('btn-export-frame-coupons').addEventListener('click', () => this.exportSamples());
        byId('btn-export-frame-accessories').addEventListener('click', () => this.exportAccessories());
        for (const selector of ['frame-bridge-width', 'frame-accessory-height']) byId(selector).addEventListener('input', () => this.refreshAccessories());
        document.addEventListener('languagechange', () => { if (this.dialog.open) this.update(); });
        this.dialog.addEventListener('close', () => this.viewer.setMesh(null));
    }

    open() {
        if (!this.grid.cells.size) { alert(i18n.t('no_active_hexes')); return; }
        this.dialog.showModal();
        const current = this.planner.getSelectedCell();
        const part = framePlan(this.grid).parts.find(item => item.cell === current)?.part;
        this.update(part?.label);
    }

    update(label = this.parts.value) {
        if (!this.dialog.open) return;
        const parts = framePlan(this.grid).parts;
        this.parts.replaceChildren(...parts.map(({ part }) => new Option(part.label, part.label)));
        if (parts.some(({ part }) => part.label === label)) this.parts.value = label;
        this.refresh();
    }

    refresh() {
        const item = framePlan(this.grid).parts.find(({ part }) => part.label === this.parts.value);
        const sample = byId('frame-workshop-kind').value === 'coupon';
        const bounds = item?.frame?.bounds;
        const mesh = sample && item ? clearanceCoupon(item.part, this.grid, Number(this.clearance.value)) :
            item?.frame && FrameGenerator.buildMesh(item.frame);
        this.viewer.setMesh(mesh);
        byId('frame-workshop-status').textContent = sample ?
            i18n.t(mesh ? 'frame_sample_dots' : 'frame_sample_space', { count: Math.round(Number(this.clearance.value) * 10) }) :
            mesh ? `${mm(bounds.width, 2)} × ${mm(bounds.height, 2)} × ${mm(item.frame.height, 2)} mm` :
                i18n.t(item?.frame?.error ?? 'alert_frames_disabled');
        byId('frame-workshop-sample-controls').hidden = !sample;
        this.refreshAccessories();
    }

    accessoryOptions() {
        return {
            width: Math.min(30, Math.max(3, byId('frame-bridge-width').valueAsNumber || 8)),
            thickness: Math.min(10, Math.max(0.8, byId('frame-accessory-height').valueAsNumber || 2))
        };
    }

    refreshAccessories() {
        const { bridges, skipped, spacer } = mountingAccessories(this.grid, this.accessoryOptions());
        byId('frame-accessory-status').textContent = i18n.t('frame_accessory_result', {
            bridges: bridges.length, skipped: skipped.length, gap: mm(this.grid.config.gap), spacer: spacer ? 1 : 0
        });
    }

    exportSamples() {
        const label = this.parts.value;
        this.dialog.close();
        return this.exporter.runExport({
            filename: `hexsplitter_clearance_${label}.zip`, progress: 'generating_stl_frames',
            selectEntries: ({ grid }) => {
                const part = framePlan(grid).parts.find(item => item.part.label === label)?.part;
                if (!part) return [];
                const meshes = [clearanceReference(part, grid), ...SAMPLE_CLEARANCES.map(clearance => clearanceCoupon(part, grid, clearance))];
                if (meshes.some(mesh => !mesh)) throw new Error(i18n.t('frame_sample_space'));
                return meshes.map(mesh => ({ mesh, name: mesh.name + '.stl' }));
            },
            generate: renderAccessory
        });
    }

    exportAccessories() {
        const options = this.accessoryOptions();
        this.dialog.close();
        return this.exporter.runExport({
            filename: 'hexsplitter_mounting.zip', progress: 'generating_stl_frames',
            selectEntries: ({ grid }) => {
                const { bridges, skipped, spacer, plan } = mountingAccessories(grid, options);
                if (!bridges.length && !spacer) throw new Error(i18n.t('frame_no_accessories'));
                const rows = ['type,file,first_tile,second_tile,x_mm,y_mm,angle_deg'];
                const files = bridges.map(joint => {
                    const name = joint.name + '.stl';
                    rows.push(['bridge', name, joint.a, joint.b, (joint.center.x - plan.wall.minX).toFixed(2),
                        (joint.center.y - plan.wall.minY).toFixed(2), joint.angle.toFixed(2)].join(','));
                    return { mesh: joint.mesh, name };
                });
                if (spacer) {
                    const name = spacer.name + '.stl';
                    rows.push(`spacer,${name},,,,,`);
                    files.push({ mesh: spacer, name });
                }
                for (const [a, b] of skipped) rows.push(`skipped,,${a},${b},,,`);
                return [...files, { name: 'mounting-list.csv', text: rows.join('\r\n') + '\r\n' }];
            },
            generate: renderAccessory
        });
    }
}

function renderAccessory(entry) {
    return { name: entry.name, blob: new Blob([entry.mesh?.stl() ?? entry.text],
        { type: entry.mesh ? 'application/sla' : 'text/csv' }) };
}
