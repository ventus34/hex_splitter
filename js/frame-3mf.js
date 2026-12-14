import FrameGenerator from './frame-generator.js';
import { frameGroupId } from './print-geometry.js';
import { rounded } from './mesh.js';

const MODEL_PATH = '3D/3dmodel.model';
const MIME = 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml';
const xml = '<?xml version="1.0" encoding="UTF-8"?>';
const yieldToPage = () => new Promise(resolve => setTimeout(resolve, 0));

export function frame3mfEntries(plan) {
    return [
        {
            name: '[Content_Types].xml',
            text: xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
                `<Default Extension="model" ContentType="${MIME}"/></Types>`
        },
        {
            name: '_rels/.rels',
            text: xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                `<Relationship Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${MODEL_PATH}"/></Relationships>`
        },
        { name: MODEL_PATH, plan }
    ];
}

export async function render3mfEntry({ name, text, plan }, signal) {
    if (text) return { name, blob: new Blob([text], { type: 'application/xml' }) };
    const chunks = [xml, '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'];
    const frames = new Map(plan.parts.map(item => [item.part.label, item.frame]));
    const items = [];
    for (const group of plan.groups) {
        signal?.throwIfAborted();
        const { vertices, triangles } = FrameGenerator.buildMesh(group.frame).indexed();
        chunks.push(`<object id="${group.number}" type="model" name="${frameGroupId(group)}"><mesh><vertices>`);
        chunks.push(vertices.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join(''));
        chunks.push('</vertices><triangles>');
        chunks.push(triangles.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join(''));
        chunks.push('</triangles></mesh></object>');
        for (const part of group.parts) {
            const { center } = frames.get(part.label);
            const x = rounded(center.x - plan.wall.minX), y = rounded(plan.wall.maxY - center.y);
            items.push(`<item objectid="${group.number}" partnumber="${part.label}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 0"/>`);
        }
        if (group.number % 8 === 0) await yieldToPage();
    }
    chunks.push('</resources><build>', ...items, '</build></model>');
    return { name, blob: new Blob(chunks, { type: MIME }) };
}
