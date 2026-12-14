import { cellKey } from './grid-topology.js';
import { i18n } from './i18n.js';
import { describeProposedGroup, fitStarter, fitWall, panelBoundsForCells, panelProposalState, proposePanels, starterCandidates } from './print-planning.js';
import { bedRotation } from './print-geometry.js';
import { mm, sizeText } from './print-report.js';

const byId = id => document.getElementById(id);
const keyOf = ({ q, r }) => cellKey(q, r);
const labelList = cells => cells.map(cell => cell.label).join(', ');

export default class PrintPlanningController {
    constructor({ grid, selection, canEdit, applyFit, applyGroups }) {
        Object.assign(this, { grid, selection, canEdit, applyFit, applyGroups });
        this.fitOutput = byId('fit-wall-options');
        this.groupOutput = byId('auto-panel-options');
        this.fitStatus = byId('fit-wall-status');
        this.groupStatus = byId('auto-panel-status');
        this.confirmGroups = byId('btn-auto-panel-apply');
        this.generation = 0;
        byId('btn-fit-current').addEventListener('click', () => this.previewFit(false));
        byId('btn-fit-starter').addEventListener('click', () => this.previewFit(true));
        byId('btn-fit-cancel').addEventListener('click', () => this.clearFit());
        byId('btn-auto-panel').addEventListener('click', () => this.previewGroups());
        byId('btn-auto-panel-cancel').addEventListener('click', () => this.clearGroups());
        this.confirmGroups.addEventListener('click', () => {
            if (!this.canEdit() || !this.proposal) return;
            let state;
            try { state = panelProposalState(this.grid, this.proposal); }
            catch {
                this.groupStatus.textContent = i18n.t('export_panel_invalid');
                return;
            }
            this.clearGroups();
            this.applyGroups(state);
            this.groupStatus.textContent = i18n.t('edit_applied');
        });
        byId('fit-wall-controls').addEventListener('input', () => this.clearFit());
        byId('auto-panel-controls').addEventListener('input', () => { this.clearGroups(); this.clearFit(); });
        document.addEventListener('languagechange', () => {
            this.clearFit();
            if (this.proposal) this.renderGroups();
        });
    }

    onChange() {
        this.clearFit();
        this.clearGroups();
        if (document.activeElement !== byId('fit-wall-gap')) byId('fit-wall-gap').value = String(this.grid.config.gap);
    }

    clearFit() {
        this.generation++;
        this.fitStatus.textContent = '';
        this.fitOutput.replaceChildren();
        byId('btn-fit-cancel').hidden = true;
    }

    clearGroups() {
        this.proposal = null;
        this.groupStatus.textContent = '';
        this.groupOutput.replaceChildren();
        this.confirmGroups.hidden = byId('btn-auto-panel-cancel').hidden = true;
    }

    number(id) {
        const element = byId(id);
        const number = element.valueAsNumber;
        if (!Number.isFinite(number)) return Number(element.defaultValue);
        return Math.max(Number(element.min), Math.min(Number(element.max), number));
    }

    async previewFit(starter) {
        if (!this.canEdit()) return;
        this.clearFit();
        const generation = this.generation;
        const options = {
            width: this.number('fit-wall-width'), height: this.number('fit-wall-height'),
            margin: this.number('fit-wall-margin'), gap: this.number('fit-wall-gap'),
            bedMargin: this.number('auto-bed-margin'), syncWidth: byId('chk-sync-frame-width').checked
        };
        byId('btn-fit-cancel').hidden = false;
        this.fitStatus.textContent = i18n.t('fit_wall_working');
        await nextFrame();
        if (generation !== this.generation || !this.canEdit()) return;
        if (!starter) {
            this.showFits([fitWall(this.grid, options)], false);
            return;
        }
        const candidates = starterCandidates(Math.round(this.number('fit-wall-count')), options.width, options.height);
        const results = [];
        for (const candidate of candidates) {
            await nextFrame();
            if (generation !== this.generation || !this.canEdit()) return;
            results.push(fitStarter(this.grid, candidate, options));
        }
        this.showFits(results, true);
    }

    showFits(results, starter) {
        const fits = results.filter(result => !result.error);
        this.fitStatus.textContent = i18n.t(fits.length ? starter ? 'fit_wall_new_effect' : 'fit_wall_existing_effect' :
            results[0]?.error ?? 'fit_wall_impossible');
        for (const fit of fits) {
            const prefix = starter ? `${fit.columns} × ${fit.rows} · ${i18n.t(fit.orientation.replace('-', '_'))} · ` : '';
            const row = document.createElement('p');
            row.className = 'feature-result';
            const description = document.createElement('span');
            description.textContent = prefix + i18n.t('fit_wall_result', {
                s: mm(fit.hexSize), gap: mm(fit.gap), size: sizeText(fit.wall),
                x: mm(fit.remainingX), y: mm(fit.remainingY)
            });
            const apply = document.createElement('button');
            apply.type = 'button';
            apply.className = 'btn btn-secondary btn-sm';
            apply.textContent = i18n.t('feature_apply');
            apply.addEventListener('click', () => {
                if (!this.canEdit()) return;
                if (starter && this.grid.cells.size && !confirm(i18n.t('confirm_replace_grid'))) return;
                this.clearFit();
                this.applyFit(fit, starter);
                this.fitStatus.textContent = i18n.t('edit_applied');
            });
            row.append(description, apply);
            this.fitOutput.append(row);
        }
    }

    previewGroups() {
        if (!this.canEdit()) return;
        this.clearGroups();
        const margin = this.number('auto-bed-margin');
        const { bedX, bedY } = this.grid.config;
        if (bedX <= 2 * margin || bedY <= 2 * margin) {
            this.groupStatus.textContent = i18n.t('auto_panel_margin');
            return;
        }
        const cells = byId('auto-panel-scope').value === 'selection' ? this.selection.cells : this.grid.getActiveCells();
        if (!cells.length) { this.groupStatus.textContent = i18n.t('edit_select_first'); return; }
        this.proposal = proposePanels(this.grid, cells, { margin, replace: byId('auto-panel-replace').checked });
        this.renderGroups();
    }

    renderGroups() {
        const proposal = this.proposal;
        const used = new Set([...proposal.groups.flatMap(group => group.cells), ...proposal.tooBig].map(keyOf));
        const singles = proposal.candidates.filter(cell => !used.has(keyOf(cell)));
        this.groupStatus.textContent = i18n.t('auto_panel_result', {
            panels: proposal.groups.length, retained: proposal.kept.length, singles: singles.length, issues: proposal.tooBig.length
        });
        byId('btn-auto-panel-cancel').hidden = false;
        const changed = proposal.groups.length || this.grid.panelExport.groups.length !== proposal.kept.length;
        this.confirmGroups.hidden = !changed;
        this.groupOutput.replaceChildren();
        if (proposal.omitted.length) this.groupNote('auto_panel_omitted_list', proposal.omitted);
        if (singles.length) this.groupNote('auto_panel_singles', singles);
        if (proposal.tooBig.length) this.groupNote('auto_panel_oversize', proposal.tooBig);
        const { bedX, bedY } = this.grid.config;
        for (const group of proposal.kept) {
            const cells = group.cells.map(({ q, r }) => this.grid.getCell(q, r));
            const bounds = panelBoundsForCells(this.grid, cells);
            const rotation = bedRotation(bounds, bedX, bedY, proposal.margin);
            this.groupNote(rotation === null ? 'auto_panel_kept_oversize' : 'auto_panel_kept', cells, bounds, rotation);
        }
        proposal.groups.forEach((group, index) => {
            const row = document.createElement('li');
            row.className = 'auto-panel-row';
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.className = 'form-input';
            input.value = labelList(group.cells);
            const info = document.createElement('span');
            info.textContent = `${i18n.t('panel_group_name', { number: proposal.kept.length + index + 1 })} · ${sizeText(group.bounds)} · ${group.rotation}°`;
            label.append(info, input);
            input.addEventListener('change', () => this.editGroup(index, input, info));
            const split = document.createElement('button');
            split.type = 'button';
            split.className = 'btn btn-secondary btn-sm';
            split.textContent = i18n.t('auto_panel_split');
            split.addEventListener('click', () => {
                if (!this.canEdit()) return;
                proposal.groups.splice(index, 1);
                this.renderGroups();
            });
            row.append(label, split);
            this.groupOutput.append(row);
        });
    }

    groupNote(key, cells, bounds, rotation) {
        const row = document.createElement('li');
        row.textContent = i18n.t(key, { cells: labelList(cells), size: bounds ? sizeText(bounds) : '', angle: rotation });
        this.groupOutput.append(row);
    }

    editGroup(index, input, note) {
        if (!this.canEdit() || !this.proposal) return;
        const proposal = this.proposal;
        const allowed = new Map(proposal.candidates.filter(cell => !proposal.tooBig.includes(cell)).map(cell => [cell.label, cell]));
        const codes = input.value.toUpperCase().split(/[\s,]+/).filter(Boolean);
        const occupied = new Set(proposal.groups.flatMap((group, i) => i === index ? [] : group.cells.map(cell => cell.label)));
        const invalid = new Set(codes).size !== codes.length || codes.some(code => !allowed.has(code) || occupied.has(code));
        const result = invalid ? { error: 'auto_panel_conflict' } :
            describeProposedGroup(this.grid, codes.map(code => allowed.get(code)), proposal.margin);
        if (result.error) {
            note.textContent = i18n.t(result.error);
            input.value = labelList(proposal.groups[index].cells);
            return;
        }
        proposal.groups[index] = result;
        this.renderGroups();
    }
}

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
