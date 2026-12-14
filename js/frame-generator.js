import HexMath from './hex-math.js';

import { Mesh, ccw, cross2, inwardDistance, polygonArea, rounded } from './mesh.js';
import { planFrameFeatures } from './frame-features.js';

export function frameOptions(config) {
    return {
        type: config.frameType ?? 'outline', width: config.frameWidth ?? 2,
        clearance: config.frameClearance ?? 0.2, height: config.frameHeight ?? 10, base: config.frameSleeveBase ?? 1.2,
        ...config.frameFeatures
    };
}

// Offset outlines should be convex. Testing every vertex against each edge
// also rejects self-intersections and edges collapsed by coordinate rounding.
function isConvexOutline(polygon) {
    return polygon.length >= 3 && polygonArea(polygon) >= 1e-6 && polygon.every((a, index) => {
        const next = (index + 1) % polygon.length;
        const b = polygon[next];
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        return length > 1e-6 && polygon.every((point, i) =>
            i === index || i === next || cross2(a, b, point) > length * 1e-8);
    });
}

const FrameGenerator = {
    /**
     * Oblicza wierzchołki wewnętrzne i zewnętrzne ramki w milimetrach (mm)
     */
    getFrameVerticesMm(cell, gridManager, widthMm, clearanceMm) {
        const config = gridManager?.config;
        if (!config) return { innerVerticesMm: [], outerVerticesMm: [] };
        const hexSize = config.hexSize;
        const orientation = config.orientation;
        const stagger = config.stagger || 'left';
        const gap = config.gap;
        
        if (!config || !Number.isFinite(hexSize) || hexSize <= 0 ||
            !Number.isFinite(widthMm) || widthMm <= 0 ||
            !Number.isFinite(clearanceMm) || clearanceMm < 0 ||
            !Number.isFinite(gap) || gap < 0 ||
            !['flat-top', 'pointy-top'].includes(orientation)) {
            return { innerVerticesMm: [], outerVerticesMm: [] };
        }

        const isDummy = !cell || cell.label === 'ramka' || cell.q === undefined;
        if (isDummy) {
            const innerHexSizeMm = hexSize + clearanceMm;
            const innerVerticesMm = HexMath.getHexVertices(0, 0, innerHexSizeMm, orientation);
            const offsetsMm = Array(6).fill(widthMm);
            const outerVerticesMm = HexMath.getOffsetPolygonVertices(innerVerticesMm, offsetsMm);
            return { innerVerticesMm, outerVerticesMm };
        }

        const posMm = HexMath.axialToPixel(cell.q, cell.r, hexSize, orientation, gap, stagger);
        const innerHexSizeMm = hexSize + clearanceMm;
        const clearanceNormal = clearanceMm * Math.sqrt(3) / 2;
        // Keep shared outer edges on the plane midway between neighboring tiles.
        // A nonpositive wall is rejected for hollow STL variants below.
        const sharedWall = gap / 2 - clearanceNormal;
        
        const legacyShape = HexMath.isLegacyShape(cell, config);
        const cutShape = cell.shape?.kind === 'cuts' || cell.shape?.kind === 'half';
        const unclippedInner = HexMath.getHexVertices(posMm.x, posMm.y, innerHexSizeMm, orientation);
        let innerVerticesMm;
        if (legacyShape) {
            const clipConfig = {
                columns: config.columns,
                rows: config.rows,
                hexSize: innerHexSizeMm,
                orientation,
                gap,
                stagger
            };
            const clipRect = HexMath.getGridClipRect(clipConfig);
            innerVerticesMm = HexMath.clipPolygonToRect(unclippedInner, clipRect.xMin, clipRect.xMax, clipRect.yMin, clipRect.yMax);
        } else if (cutShape) {
            // Offset the actual opening, including every cut edge, by the same clearance
            // the regular hex uses perpendicular to its original edges.
            const opening = HexMath.getCellVertices(cell, config);
            innerVerticesMm = HexMath.getOffsetPolygonVertices(opening, opening.map(() => clearanceNormal));
        } else {
            innerVerticesMm = unclippedInner;
        }
        
        // 2. Oblicz offset dla każdej krawędzi innerVerticesMm
        const offsetsMm = [];
        const n = innerVerticesMm.length;
        
        if (legacyShape || cutShape) {
            for (let i = 0; i < n; i++) {
                const p1 = innerVerticesMm[i];
                const p2 = innerVerticesMm[(i + 1) % n];
                
                let wall = widthMm;
                for (let k = 0; k < 6; k++) {
                    if (!HexMath.isEdgeShared(cell, k, gridManager)) continue;
                    const a = unclippedInner[k];
                    const b = unclippedInner[(k + 1) % 6];
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    if (dx * (p2.x - p1.x) + dy * (p2.y - p1.y) <= 0) continue;
                    const length = Math.hypot(dx, dy);
                    const distance = p => (dx * (p.y - a.y) - dy * (p.x - a.x)) / length;
                    const inset = distance(p1);
                    if (Math.abs(inset - distance(p2)) > 1e-6) continue;
                    // A shallow cut can still leave too little room for the full wall.
                    wall = Math.abs(inset) < 1e-6 ? sharedWall : Math.min(widthMm, sharedWall + inset);
                    break;
                }
                offsetsMm.push(wall);
            }
        } else {
            for (let i = 0; i < 6; i++) {
                const isShared = HexMath.isEdgeShared(cell, i, gridManager);
                offsetsMm.push(isShared ? sharedWall : widthMm);
            }
        }
        
        // 3. Oblicz zewnętrzne wierzchołki
        const outerVerticesMm = HexMath.getOffsetPolygonVertices(innerVerticesMm, offsetsMm);
        
        return { innerVerticesMm, outerVerticesMm };
    },

    /**
     * Tworzy kod SVG z rysunkiem ramki dla danego heksu z uwzględnieniem parametrów
     */
    createFrameSVG(cell, gridManager, type, widthMm, clearanceMm, color = '#1a1a1a') {
        const { innerVerticesMm, outerVerticesMm } = this.getFrameVerticesMm(cell, gridManager, widthMm, clearanceMm);
        
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        outerVerticesMm.forEach(v => {
            if (v.x < minX) minX = v.x;
            if (v.x > maxX) maxX = v.x;
            if (v.y < minY) minY = v.y;
            if (v.y > maxY) maxY = v.y;
        });
        
        const w = maxX - minX;
        const h = maxY - minY;
        
        const toRelative = (v) => ({
            x: v.x - minX,
            y: v.y - minY
        });
        
        const innerVertices = innerVerticesMm.map(toRelative);
        const outerVertices = outerVerticesMm.map(toRelative);
        
        const verticesToPathD = (vertices) => {
            return vertices.map((v, idx) => `${idx === 0 ? 'M' : 'L'} ${v.x.toFixed(3)} ${v.y.toFixed(3)}`).join(' ') + ' Z';
        };
        
        const outerD = verticesToPathD(outerVertices);
        const innerD = verticesToPathD(innerVertices);
        
        let paths = '';
        if (type === 'backing') {
            paths = `<path d="${outerD}" fill="${color}" />`;
        } else if (type === 'outline') {
            paths = `<path d="${outerD} ${innerD}" fill="${color}" fill-rule="evenodd" />`;
        } else if (type === 'sleeve') {
            const darkColor = this.adjustColorBrightness(color, -20);
            paths = `<path d="${outerD}" fill="${darkColor}" />\n  <path d="${outerD} ${innerD}" fill="${color}" fill-rule="evenodd" />`;
        }

        const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="${w.toFixed(2)}mm" height="${h.toFixed(2)}mm" viewBox="0 0 ${w.toFixed(2)} ${h.toFixed(2)}">
  ${paths}
</svg>`;

        return svgContent;
    },

    adjustColorBrightness(hex, percent) {
        let num = parseInt(hex.replace("#",""), 16),
            amt = Math.round(2.55 * percent),
            R = (num >> 16) + amt,
            G = (num >> 8 & 0x00FF) + amt,
            B = (num & 0x0000FF) + amt;
        return "#" + (0x1000000 + (R<255?R<0?0:R:255)*0x10000 + (G<255?G<0?0:G:255)*0x100 + (B<255?B<0?0:B:255)).toString(16).slice(1);
    },

    describe(cell, grid, options = frameOptions(grid.config)) {
        const { type, width, clearance, height, base } = options;
        const { innerVerticesMm, outerVerticesMm } = this.getFrameVerticesMm(cell, grid, width, clearance);
        const bounds = HexMath.getPolygonBounds(outerVerticesMm);
        const center = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 };
        const local = polygon => ccw(polygon.map(point => ({
            x: rounded(point.x - center.x), y: rounded(center.y - point.y)
        })));
        const outer = local(outerVerticesMm);
        const inner = local(innerVerticesMm);
        const floor = type === 'sleeve' ? rounded(Math.min(base, height - 0.4)) : type === 'backing' ? height : 0;
        const label = cell?.label ?? 'custom';
        const model = { label, type, outer, inner, floor, height, bounds, center, innerVerticesMm, outerVerticesMm };
        if (!isConvexOutline(outer) ||
            !['outline', 'backing', 'sleeve'].includes(type) ||
            !Number.isFinite(height) || height <= 0 ||
            !Number.isFinite(base) || base <= 0 || (type === 'sleeve' && floor <= 0)) {
            return { ...model, error: 'export_invalid_frame' };
        }
        // Offset polygons can turn inside out once a shared wall has collapsed.
        if (type !== 'backing' && (inner.length !== outer.length ||
            inner.some(point => !(inwardDistance(outer, point) > 1e-6)))) {
            return { ...model, error: 'export_invalid_frame' };
        }
        const features = type === 'outline' ? { holes: [] } :
            planFrameFeatures(label, type === 'sleeve' ? inner : outer, floor, options);
        return { ...model, ...features };
    },

    buildMesh(model) {
        if (model.error) return null;
        const { label, outer, inner, type, floor, height, holes } = model;
        const mesh = new Mesh('ramka_' + label);
        const through = holes.filter(hole => hole.through).map(hole => hole.polygon);
        if (type !== 'outline') {
            mesh.cap(outer, holes.map(hole => hole.polygon), 0, false);
            const top = type === 'sleeve' ? inner : outer;
            mesh.cap(top, through, floor, true);
            for (const hole of holes) {
                mesh.walls(hole.polygon, 0, hole.depth, true);
                if (!hole.through) mesh.cap(hole.polygon, [], hole.depth, false);
            }
        }
        if (type !== 'backing') {
            mesh.walls(inner, floor, height, true);
            mesh.cap(outer, [inner], height, true);
        }
        if (type === 'outline') mesh.cap(outer, [inner], 0, false);
        mesh.walls(outer, 0, height);
        return mesh;
    },

    generateFrameSTL(cell, grid, type, width, clearance, height, base = 1.2) {
        const options = { ...frameOptions(grid.config), type, width, clearance, height, base };
        return this.buildMesh(this.describe(cell, grid, options))?.stl() ?? '';
    }
};

export default FrameGenerator;
