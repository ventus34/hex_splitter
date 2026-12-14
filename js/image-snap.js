export function snapAxis(value, min, max, tolerance) {
    const position = Math.max(min, Math.min(max, value));
    if (!(tolerance > 0) || max - min < 1e-8) return { position };
    const anchors = [min, (min + max) / 2, max];
    let best = -1;
    for (let i = 0; i < anchors.length; i++) {
        if (Math.abs(anchors[i] - position) <= tolerance &&
            (best < 0 || Math.abs(anchors[i] - position) < Math.abs(anchors[best] - position))) best = i;
    }
    return best < 0 ? { position } : { position: anchors[best], guide: best / 2 };
}
