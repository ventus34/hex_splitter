import HexMath from './hex-math.js';
import { cellKey } from './grid-topology.js';
import { expandCellParts, getCellSideCutDepth, getSideOutwardNormal, oppositeSide } from './corner-seams.js';
import { i18n } from './i18n.js';
import { QUALITY_COLORS } from './print-report.js';

class WallPlanner {
    constructor(canvasId, gridManager, imageProcessor) {
        this.canvas = document.getElementById(canvasId);
        this.ctx = this.canvas.getContext('2d');
        this.gridManager = gridManager;
        this.imageProcessor = imageProcessor;

        // Stan widoku (Pan & Zoom)
        this.zoom = 1.0;
        this.fitView = true;
        this.panX = 0;
        this.panY = 0;
        
        // Stan interakcji
        this.isPanning = false;
        this.startX = 0;
        this.startY = 0;
        this.hoveredCellKey = null;
        
        // Tryb interakcji (siatka / zdjęcia / grupy PNG)
        this.interactionMode = 'grid'; // 'grid' | 'image' | 'groups'

        this.renderRequested = false;
        this.renderTransform = null;
        this.selectedCellKey = null;
        this.pendingTouch = null;

        this.initEvents();
        this.resizeObserver = new ResizeObserver(() => {
            if (this.canvas.parentElement.clientWidth) this.resize();
        });
        this.resizeObserver.observe(this.canvas.parentElement);
    }

    /**
     * Zleca renderowanie w kolejnej klatce animacji (requestAnimationFrame)
     */
    scheduleRender() {
        if (this.renderRequested) return;
        this.renderRequested = true;
        requestAnimationFrame(() => {
            this.renderRequested = false;
            this.render();
        });
    }

    resize() {
        const wrapper = this.canvas.parentElement;
        if (this.canvas.width === wrapper.clientWidth && this.canvas.height === wrapper.clientHeight) return;
        this.canvas.width = wrapper.clientWidth;
        this.canvas.height = wrapper.clientHeight;
        if (this.fitView) this.centerGrid();
        else if (this.getSelectedCell()) this.revealCell(this.getSelectedCell());
        this.scheduleRender();
    }

    centerGrid() {
        this.fitView = true;
        const bbox = this.gridManager.getBoundingBoxMm();
        if (!bbox.width || !bbox.height || !this.canvas.width || !this.canvas.height) return;
        const corners = [
            { x: bbox.minX, y: bbox.minY },
            { x: bbox.maxX, y: bbox.maxY }
        ];
        const config = this.gridManager.config;
        if (this.interactionMode === 'grid' && this.gridEditor) {
            for (const candidate of this.gridEditor.candidates.values()) {
                corners.push(...HexMath.getCellVertices(candidate, config));
            }
        }
        const fit = HexMath.getPolygonBounds(corners);
        const scaleX = (this.canvas.width - 24) / fit.width;
        const scaleY = (this.canvas.height - 24) / fit.height;
        this.zoom = Math.max(0.005, Math.min(scaleX, scaleY, 4));
        this.panX = (bbox.minX + bbox.width / 2 - fit.minX - fit.width / 2) * this.zoom;
        this.panY = (bbox.minY + bbox.height / 2 - fit.minY - fit.height / 2) * this.zoom;
        this.scheduleRender();
    }

    /**
     * Zamienia współrzędne ekranowe na mm
     */
    screenToWorld(screenX, screenY) {
        const bbox = this.renderTransform?.bbox || this.gridManager.getBoundingBoxMm();
        const gridCenterX = bbox.minX + bbox.width / 2;
        const gridCenterY = bbox.minY + bbox.height / 2;

        const worldX = (screenX - this.canvas.width / 2 - this.panX) / this.zoom + gridCenterX;
        const worldY = (screenY - this.canvas.height / 2 - this.panY) / this.zoom + gridCenterY;

        return { x: worldX, y: worldY };
    }

    /**
     * Zamienia współrzędne mm na ekranowe
     */
    worldToScreen(worldX, worldY) {
        const bbox = this.renderTransform?.bbox || this.gridManager.getBoundingBoxMm();
        const gridCenterX = bbox.minX + bbox.width / 2;
        const gridCenterY = bbox.minY + bbox.height / 2;

        const screenX = (worldX - gridCenterX) * this.zoom + this.canvas.width / 2 + this.panX;
        const screenY = (worldY - gridCenterY) * this.zoom + this.canvas.height / 2 + this.panY;

        return { x: screenX, y: screenY };
    }

    getSelectedCell() {
        return this.selectedCellKey ? this.gridManager.cells.get(this.selectedCellKey) ?? null : null;
    }

    getCellAtClientPoint(clientX, clientY, includeCandidates = false) {
        const rect = this.canvas.getBoundingClientRect();
        const point = this.screenToWorld(clientX - rect.left, clientY - rect.top);
        return this.gridManager.getCellAtPoint(point, includeCandidates ? this.gridEditor?.candidates : null);
    }

    selectGridPoint(clientX, clientY) {
        const cell = this.getCellAtClientPoint(clientX, clientY, true);
        if (cell?.edge !== undefined) {
            this.photoEditor?.close();
            this.gridEditor?.add(cell.q, cell.r);
        } else {
            this.gridEditor?.setSelection(cell);
            this.photoEditor?.select(cell);
        }
    }

    selectPhotoCell(cell) {
        this.selectedCellKey = cell ? cellKey(cell.q, cell.r) : null;
        if (cell) document.getElementById('planner-live-status').textContent = i18n.t('selected_hex', { code: cell.label });
        this.photoEditor?.select(cell);
        this.canvas.dispatchEvent(new Event('tilefocus'));
    }

    handleCanvasKeydown(e) {
        if (e.key === 'Escape' && this.photoEditor?.close()) { e.preventDefault(); return; }
        const active = this.getSelectedCell() ?? this.gridManager.getActiveCells()[0];
        if (this.selectionEditor?.keyboard(e, active)) { e.preventDefault(); return; }
        if (e.key === 'Escape') {
            if (this.interactionMode === 'groups') {
                this.panelController?.resetSelection();
                this.panelController?.refresh();
            } else if (this.interactionMode === 'grid') {
                this.gridEditor?.setSelection(null);
            }
            return;
        }
        if (e.key === 'Delete' && this.interactionMode === 'grid') {
            e.preventDefault();
            this.gridEditor?.remove();
            return;
        }

        const current = active;
        if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            if (this.interactionMode === 'groups') this.panelController?.selectCell(current);
            else if (this.interactionMode === 'image') this.selectPhotoCell(current);
            else {
                this.gridEditor?.setSelection(current);
                this.photoEditor?.select(current);
            }
            return;
        }

        const directions = {
            ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]
        };
        const direction = directions[e.key];
        if (!direction || !current) return;
        e.preventDefault();
        const [dc, dr] = direction;
        let best = null;
        let bestScore = Infinity;
        for (const cell of this.gridManager.cells.values()) {
            const x = cell.col - current.col;
            const y = cell.row - current.row;
            const forward = x * dc + y * dr;
            const lateral = Math.abs(x * dr - y * dc);
            if (forward <= 0) continue;
            const score = forward + 2 * lateral;
            if (score < bestScore) { best = cell; bestScore = score; }
        }
        const target = best ?? current;
        if (this.interactionMode === 'grid') {
            if (e.shiftKey && this.selectionEditor) {
                this.selectionEditor.anchor ??= current;
                const origin = this.selectionEditor.anchor;
                const { hexSize, orientation, gap, stagger } = this.gridManager.config;
                this.selectionEditor.selectRect(
                    HexMath.axialToPixel(origin.q, origin.r, hexSize, orientation, gap, stagger),
                    HexMath.axialToPixel(target.q, target.r, hexSize, orientation, gap, stagger), true
                );
            }
            this.gridEditor?.setSelection(target);
        }
        else {
            this.selectedCellKey = `${target.q},${target.r}`;
            this.hoveredCellKey = this.selectedCellKey;
            const liveStatus = document.getElementById('planner-live-status');
            if (liveStatus) liveStatus.textContent = target.label;
            this.canvas.dispatchEvent(new Event('tilefocus'));
            this.scheduleRender();
        }
        this.revealCell(target);
    }

    revealCell(cell) {
        const polygon = cell.edge === undefined
            ? this.gridManager.getCellVertices(cell)
            : HexMath.getCellVertices(cell, this.gridManager.config);
        const { minX, minY, width, height } = HexMath.getPolygonBounds(polygon);
        const point = this.worldToScreen(minX + width / 2, minY + height / 2);
        const fit = (n, limit) => Math.min(Math.max(n, 24), Math.max(24, limit - 24));
        this.panX += fit(point.x, this.canvas.width) - point.x;
        this.panY += fit(point.y, this.canvas.height) - point.y;
        this.scheduleRender();
    }

    /**
     * Inicjalizuje zdarzenia myszy, dotyku i drag-and-drop
     */
    initEvents() {
        // Blokada prawego przycisku myszy dla przeciągania (pan)
        this.canvas.addEventListener('contextmenu', e => e.preventDefault());

        // Mousedown / Touchstart
        this.canvas.addEventListener('pointerdown', e => {
            if (!e.isPrimary || this.photoEditor?.drag) return;
            this.photoEditor?.finishInput();
            if (this.photoEditor?.beginHandleDrag(e)) return;
            if (this.selectionEditor?.pointerDown(e)) {
                this.photoEditor?.close();
                return;
            }
            if (e.pointerType === 'touch') {
                e.preventDefault();
                this.canvas.focus({ preventScroll: true });
                this.canvas.setPointerCapture?.(e.pointerId);
                if (this.interactionMode !== 'image') {
                    const target = this.photoEditor?.target();
                    if (target && this.getCellAtClientPoint(e.clientX, e.clientY) === target.cell && this.photoEditor.beginDrag(e)) return;
                    this.pendingTouch = { x: e.clientX, y: e.clientY, mode: this.interactionMode === 'groups' ? 'group' : 'select' };
                    return;
                }
            }
            if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey)) {
                // Środkowy, prawy lub LPM z Shift = Przesuwanie (Pan)
                this.isPanning = true;
                this.fitView = false;
                this.startX = e.clientX - this.panX;
                this.startY = e.clientY - this.panY;
                this.canvas.style.cursor = 'grabbing';
            } else if (e.button === 0) {
                if (this.interactionMode === 'grid') {
                    this.selectGridPoint(e.clientX, e.clientY);
                    this.photoEditor?.beginDrag(e);
                    return;
                }
                const cell = this.getCellAtClientPoint(e.clientX, e.clientY);

                if (this.interactionMode === 'image') {
                    if (cell || !this.photoEditor?.hitsPreview(e.clientX, e.clientY)) this.selectPhotoCell(cell);
                    if (this.photoEditor?.beginDrag(e)) return;
                } else if (cell) {
                    this.panelController?.selectCell(cell);
                }
                if (e.pointerType === 'touch') {
                    this.pendingTouch = { x: e.clientX, y: e.clientY, mode: 'pan' };
                }
            }
        });

        // Pointer movement handles mouse, pen and touch with the same coordinate path.
        this.canvas.addEventListener('pointermove', e => {
            if (!e.isPrimary || this.photoEditor?.moveDrag(e)) return;
            if (this.selectionEditor?.pointerMove(e)) return;
            if (this.pendingTouch) {
                const dx = e.clientX - this.pendingTouch.x;
                const dy = e.clientY - this.pendingTouch.y;
                if (!this.isPanning && Math.hypot(dx, dy) > 8) {
                    this.isPanning = true;
                    this.fitView = false;
                    this.startX = this.pendingTouch.x - this.panX;
                    this.startY = this.pendingTouch.y - this.panY;
                    this.pendingTouch = { ...this.pendingTouch, mode: 'pan' };
                    this.canvas.style.cursor = 'grabbing';
                }
                if (this.isPanning) {
                    this.panX = e.clientX - this.startX;
                    this.panY = e.clientY - this.startY;
                    this.scheduleRender();
                }
                return;
            }
            if (this.isPanning) {
                this.panX = e.clientX - this.startX;
                this.panY = e.clientY - this.startY;
                this.scheduleRender();
            } else {
                const cell = this.getCellAtClientPoint(e.clientX, e.clientY, this.interactionMode === 'grid');
                const newKey = cell ? `${cell.q},${cell.r}` : null;
                const target = this.photoEditor?.target();
                const canGrab = target && this.photoEditor.canMove(target) &&
                    (cell === target.cell || (!cell && this.interactionMode === 'image' && this.photoEditor.hitsPreview(e.clientX, e.clientY)));
                const handleCursor = this.photoEditor?.getCursorAt(e.clientX, e.clientY);
                this.canvas.style.cursor = handleCursor || (canGrab ? 'grab' : '');

                if (this.hoveredCellKey !== newKey) {
                    this.hoveredCellKey = newKey;
                    this.scheduleRender();
                }
            }
        });

        // Mouseup
        window.addEventListener('pointerup', e => {
            if (!e.isPrimary) return;
            this.selectionEditor?.pointerUp(e);
            if (this.pendingTouch?.mode === 'select' && this.interactionMode === 'grid') {
                this.selectGridPoint(this.pendingTouch.x, this.pendingTouch.y);
            } else if (this.pendingTouch?.mode === 'group' && this.interactionMode === 'groups') {
                const cell = this.getCellAtClientPoint(this.pendingTouch.x, this.pendingTouch.y);
                if (cell) this.panelController?.selectCell(cell);
            }
            this.pendingTouch = null;
            if (this.isPanning) {
                this.isPanning = false;
                this.canvas.style.cursor = 'default';
            }
        });
        window.addEventListener('pointercancel', e => {
            if (!e.isPrimary) return;
            this.selectionEditor?.pointerUp(e, true);
            this.pendingTouch = null;
            this.isPanning = false;
            this.canvas.style.cursor = 'default';
        });

        this.canvas.addEventListener('keydown', e => this.handleCanvasKeydown(e));

        // Wheel (Zoom)
        this.canvas.addEventListener('wheel', e => {
            e.preventDefault();
            if (this.photoEditor?.drag) return;
            const rect = this.canvas.getBoundingClientRect();
            const mouseX = e.clientX - rect.left;
            const mouseY = e.clientY - rect.top;

            // Punkt pod myszką w układzie "world"
            const worldBefore = this.screenToWorld(mouseX, mouseY);

            this.fitView = false;
            const zoomFactor = 1.15;
            if (e.deltaY < 0) {
                this.zoom *= zoomFactor;
            } else {
                this.zoom /= zoomFactor;
            }
            this.zoom = Math.min(Math.max(this.zoom, 0.005), 4.0);

            // Wylicz nową pozycję pan, aby zachować punkt pod myszką
            const bbox = this.gridManager.getBoundingBoxMm();
            const gridCenterX = bbox.minX + bbox.width / 2;
            const gridCenterY = bbox.minY + bbox.height / 2;

            this.panX = mouseX - this.canvas.width / 2 - (worldBefore.x - gridCenterX) * this.zoom;
            this.panY = mouseY - this.canvas.height / 2 - (worldBefore.y - gridCenterY) * this.zoom;

            this.scheduleRender();
        }, { passive: false });

        // HTML5 Drag & Drop do przeciągania grafik na heksy
        this.canvas.addEventListener('dragover', e => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            
            const cell = this.getCellAtClientPoint(e.clientX, e.clientY);
            const newKey = (cell && cell.enabled) ? `${cell.q},${cell.r}` : null;

            if (this.hoveredCellKey !== newKey) {
                this.hoveredCellKey = newKey;
                this.scheduleRender();
            }
        });

        this.canvas.addEventListener('dragleave', () => {
            this.hoveredCellKey = null;
            this.scheduleRender();
        });

        this.canvas.addEventListener('drop', e => {
            e.preventDefault();
            
            const imageId = e.dataTransfer.getData('text/plain');
            if (!imageId) return;

            const cell = this.getCellAtClientPoint(e.clientX, e.clientY);
            this.selectionEditor?.assignAt(cell, imageId);
        });
    }

    drawImageGuides(guides) {
        if (!guides) return;
        const { bounds, x, y } = guides;
        if (x === undefined && y === undefined) return;
        const a = this.worldToScreen(bounds.minX, bounds.minY);
        const b = this.worldToScreen(bounds.maxX, bounds.maxY);
        const ctx = this.ctx;
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 3]);
        if (x !== undefined) {
            const guideX = a.x + (b.x - a.x) * x;
            ctx.moveTo(guideX, a.y); ctx.lineTo(guideX, b.y);
        }
        if (y !== undefined) {
            const guideY = a.y + (b.y - a.y) * y;
            ctx.moveTo(a.x, guideY); ctx.lineTo(b.x, guideY);
        }
        ctx.stroke();
        ctx.restore();
    }

    /**
     * Główna funkcja renderująca
     */
    render() {
        // getBoundingBoxMm walks every active cell. Snapshot it once per frame so every
        // vertex projection in this render is constant-time and stays consistent.
        this.renderTransform = { bbox: this.gridManager.getBoundingBoxMm() };
        try {
            this.renderFrame();
            this.selectionEditor?.drawOverlay(this.ctx);
            this.drawImageGuides(this.photoEditor?.drag?.guides);
        } finally {
            this.renderTransform = null;
        }
    }

    renderFrame() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

        // Narysuj tło (szara siatka pomocnicza w tle)
        this.drawBackgroundGrid();

        const imageMode = document.querySelector('input[name="image-mode"]:checked')?.value || 'single';
        const { hexSize, orientation } = this.gridManager.config;
        const nominal = HexMath.getHexDimensions(hexSize, orientation);
        const photo = this.photoEditor?.draw(this.ctx, nominal);
        const hoveredGroup = imageMode === 'span'
            ? this.gridManager.cells.get(this.hoveredCellKey)?.groupId : null;
        for (const [key, cell] of this.gridManager.cells) {
            if (cell.enabled) this.drawCell(photo?.draft?.cells.get(key) ?? cell, nominal, hoveredGroup, photo);
        }
        this.drawCornerSeams();
        if (this.interactionMode === 'grid') this.drawNeighbors();
        this.panelController?.drawOverlay(this.ctx);
        this.photoEditor?.drawHandles(this.ctx, nominal, photo);
    }

    drawCornerSeams() {
        const seams = this.gridManager.cornerSeams;
        if (!seams?.length) return;
        const { hexSize, orientation, gap, stagger } = this.gridManager.config;
        const apothem = Math.sqrt(3) * hexSize / 2;
        const ctx = this.ctx;
        ctx.save();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;

        for (const seam of seams) {
            const cellA = this.gridManager.getCell(seam.a.q, seam.a.r);
            const cellB = this.gridManager.getCell(seam.b.q, seam.b.r);
            if (!cellA?.enabled || !cellB?.enabled) continue;
            const u = getSideOutwardNormal(seam.side, orientation);
            const dA = getCellSideCutDepth(cellA, seam.side, hexSize);
            const dB = getCellSideCutDepth(cellB, oppositeSide(seam.side), hexSize);
            const posA = HexMath.axialToPixel(cellA.q, cellA.r, hexSize, orientation, gap, stagger);
            const posB = HexMath.axialToPixel(cellB.q, cellB.r, hexSize, orientation, gap, stagger);
            const pA = this.worldToScreen(posA.x + (apothem - dA) * u.x, posA.y + (apothem - dA) * u.y);
            const pB = this.worldToScreen(posB.x - (apothem - dB) * u.x, posB.y - (apothem - dB) * u.y);

            ctx.beginPath();
            ctx.setLineDash([4, 3]);
            ctx.moveTo(pA.x, pA.y);
            ctx.lineTo(pB.x, pB.y);
            ctx.stroke();

            const tx = -u.y * 5;
            const ty = u.x * 5;
            ctx.beginPath();
            ctx.setLineDash([]);
            ctx.moveTo(pA.x - tx, pA.y - ty);
            ctx.lineTo(pA.x + tx, pA.y + ty);
            ctx.moveTo(pB.x - tx, pB.y - ty);
            ctx.lineTo(pB.x + tx, pB.y + ty);
            ctx.stroke();
        }
        ctx.restore();
    }

    drawNeighbors() {
        if (!this.gridEditor?.candidates.size) return;
        const ctx = this.ctx;
        ctx.save();
        ctx.lineWidth = 1.5;
        for (const cell of this.gridEditor.candidates.values()) {
            const config = this.gridManager.config;
            const vertices = HexMath.getCellVertices(cell, config);
            const { x, y } = HexMath.axialToPixel(cell.q, cell.r, config.hexSize, config.orientation, config.gap, config.stagger);
            const center = this.worldToScreen(x, y);
            ctx.beginPath();
            for (const vertex of vertices) {
                const point = this.worldToScreen(vertex.x, vertex.y);
                ctx.lineTo(point.x, point.y);
            }
            ctx.closePath();
            ctx.fillStyle = 'rgba(88, 166, 255, 0.08)';
            ctx.fill();
            ctx.strokeStyle = 'rgba(88, 166, 255, 0.5)';
            ctx.setLineDash([5, 4]);
            ctx.stroke();
            ctx.fillStyle = '#93c5fd';
            ctx.font = 'bold 14px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('+', center.x, center.y);
        }
        ctx.restore();
    }

    drawCell(cell, nominal, hoveredGroup, photo) {
        const { hexSize, orientation, gap, stagger } = this.gridManager.config;
        const world = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
        const center = this.worldToScreen(world.x, world.y);
        const margin = hexSize * this.zoom + 14;
        if (center.x < -margin || center.y < -margin ||
            center.x > this.canvas.width + margin || center.y > this.canvas.height + margin) return;

        const isSplit = cell.shape?.kind === 'split';
        const parts = isSplit ? expandCellParts(cell, this.gridManager.config) : [cell];
        if (!parts.length) return;

        const ctx = this.ctx;
        const key = cellKey(cell.q, cell.r);
        const selected = this.interactionMode === 'grid' && this.selectedCellKey === key;
        const inPhoto = photo && (photo.key === key || (cell.imageId === photo.image.id &&
            (photo.mode === 'single' || (photo.groupId && cell.groupId === photo.groupId))));
        const highlighted = selected || photo?.key === key || this.hoveredCellKey === key || (hoveredGroup && cell.groupId === hoveredGroup);
        const image = this.imageProcessor.getImage(cell.imageId);
        const source = image ? this.imageProcessor.getRotatedCanvasOrImage(image) : null;
        const width = nominal.width * this.zoom;
        const height = nominal.height * this.zoom;
        const drawX = center.x - width / 2;
        const drawY = center.y - height / 2;

        for (const part of parts) {
            const vertices = isSplit
                ? HexMath.getCellVertices(part, this.gridManager.config)
                : this.gridManager.getCellVertices(cell);
            if (!vertices.length) continue;
            const path = new Path2D();
            let sumX = 0;
            let sumY = 0;
            vertices.forEach((vertex, index) => {
                const { x, y } = this.worldToScreen(vertex.x, vertex.y);
                if (index === 0) path.moveTo(x, y);
                else path.lineTo(x, y);
                sumX += x;
                sumY += y;
            });
            path.closePath();

            ctx.save();
            if (source) {
                const crop = part.cropRegion;
                ctx.save();
                ctx.clip(path);
                if (photo && !inPhoto) ctx.globalAlpha = 0.58;
                if (photo?.liveRotation && inPhoto) {
                    const { img, angleRad, rotW, rotH } = photo.liveRotation;
                    const c = crop ?? { x: 0, y: 0, w: rotW, h: rotH };
                    const scaleX = width / c.w;
                    const scaleY = height / c.h;
                    ctx.translate(drawX + (rotW / 2 - c.x) * scaleX, drawY + (rotH / 2 - c.y) * scaleY);
                    ctx.rotate(angleRad);
                    ctx.drawImage(img.imgElement, -(img.width * scaleX) / 2, -(img.height * scaleY) / 2, img.width * scaleX, img.height * scaleY);
                } else if (crop) ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, drawX, drawY, width, height);
                else ctx.drawImage(source, drawX, drawY, width, height);
                ctx.restore();
            } else {
                ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
                ctx.fill(path);
            }

            ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
            ctx.lineWidth = 1.5;
            if (cell.exceedsBedSize) {
                ctx.fillStyle = 'rgba(244, 63, 94, 0.14)';
                ctx.fill(path);
                ctx.strokeStyle = '#f43f5e';
                ctx.lineWidth = 2.5;
                ctx.setLineDash([4, 4]);
            }
            ctx.stroke(path);
            ctx.setLineDash([]);

            const chosen = this.interactionMode === 'grid' && this.selectionEditor?.keys.has(key);
            if (chosen) {
                ctx.fillStyle = '#38bdf83d';
                ctx.fill(path);
                ctx.strokeStyle = '#38bdf8';
                ctx.lineWidth = 3;
                ctx.stroke(path);
            }
            const quality = this.qualityMap?.get(key);
            if (quality) {
                ctx.fillStyle = QUALITY_COLORS[quality.level] + '38';
                ctx.fill(path);
                ctx.strokeStyle = QUALITY_COLORS[quality.level];
                ctx.lineWidth = 3;
                ctx.stroke(path);
            }

            if (highlighted) {
                ctx.strokeStyle = '#58a6ff';
                ctx.lineWidth = 2.5;
                ctx.stroke(path);
            }

            if (nominal.width * this.zoom >= 18) {
                const x = sumX / vertices.length;
                const y = sumY / vertices.length;
                ctx.font = `600 ${Math.max(10, Math.min(13, 11.5 * this.zoom))}px Inter, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                const label = cell.locked ? '🔒 ' + part.label : part.label;
                const textWidth = ctx.measureText(label).width;
                const pillX = x - textWidth / 2 - 5;
                const pillY = y - 9;
                const pillW = textWidth + 10;
                const pillH = 18;
                ctx.fillStyle = 'rgba(13, 14, 17, 0.78)';
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
                ctx.lineWidth = 1;
                ctx.beginPath();
                if (typeof ctx.roundRect === 'function') ctx.roundRect(pillX, pillY, pillW, pillH, 4);
                else ctx.rect(pillX, pillY, pillW, pillH);
                ctx.fill();
                ctx.stroke();
                ctx.fillStyle = '#e5e7eb';
                ctx.fillText(label, x, y);
            } else if (cell.locked) {
                ctx.fillStyle = '#facc15';
                ctx.beginPath();
                ctx.arc(sumX / vertices.length, sumY / vertices.length, 2.5, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.restore();
        }

        if (isSplit) {
            const apothem = Math.sqrt(3) * hexSize / 2;
            const u = getSideOutwardNormal(cell.shape.axis + 3, orientation);
            const trimMm = cell.shape.trimMm ?? 0;
            const d1 = -apothem + cell.shape.positionMm - trimMm;
            const d2 = -apothem + cell.shape.positionMm + trimMm;
            const p1 = this.worldToScreen(world.x + d1 * u.x, world.y + d1 * u.y);
            const p2 = this.worldToScreen(world.x + d2 * u.x, world.y + d2 * u.y);
            ctx.save();
            ctx.strokeStyle = '#f59e0b';
            ctx.lineWidth = 2;
            if (trimMm > 0) {
                ctx.beginPath();
                ctx.setLineDash([4, 3]);
                ctx.moveTo(p1.x, p1.y);
                ctx.lineTo(p2.x, p2.y);
                ctx.stroke();
            }
            const tick = trimMm > 0 ? 5 : Math.min(12, hexSize * this.zoom * 0.35);
            const tx = -u.y * tick;
            const ty = u.x * tick;
            ctx.beginPath();
            ctx.setLineDash(trimMm > 0 ? [] : [4, 3]);
            ctx.moveTo(p1.x - tx, p1.y - ty);
            ctx.lineTo(p1.x + tx, p1.y + ty);
            if (trimMm > 0) {
                ctx.moveTo(p2.x - tx, p2.y - ty);
                ctx.lineTo(p2.x + tx, p2.y + ty);
            }
            ctx.stroke();
            ctx.restore();
        }
    }

    /**
     * Rysuje siatkę kropek lub cienkich linii w tle, aby ułatwić orientację
     */
    drawBackgroundGrid() {
        this.ctx.save();
        this.ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';

        const size = 28;
        const width = this.canvas.width;
        const height = this.canvas.height;
        const startX = ((this.panX % size) + size) % size;
        const startY = ((this.panY % size) + size) % size;

        for (let x = startX; x < width; x += size) {
            for (let y = startY; y < height; y += size) {
                this.ctx.fillRect(x - 0.6, y - 0.6, 1.2, 1.2);
            }
        }

        this.ctx.restore();
    }
}

export default WallPlanner;
