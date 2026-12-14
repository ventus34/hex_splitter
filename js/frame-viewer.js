import { i18n } from './i18n.js';

export default class FrameViewer {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.reset();
        this.observer = new ResizeObserver(() => this.draw());
        this.observer.observe(canvas);
        canvas.addEventListener('pointerdown', event => {
            if (event.button !== 0 || !this.mesh) return;
            canvas.setPointerCapture(event.pointerId);
            this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
        });
        canvas.addEventListener('pointermove', event => {
            if (event.pointerId !== this.drag?.id) return;
            this.yaw += (event.clientX - this.drag.x) * 0.012;
            this.pitch += (event.clientY - this.drag.y) * 0.012;
            this.drag.x = event.clientX;
            this.drag.y = event.clientY;
            this.draw();
        });
        canvas.addEventListener('lostpointercapture', () => { this.drag = null; });
        canvas.addEventListener('wheel', event => {
            event.preventDefault();
            this.adjustZoom(event.deltaY > 0 ? 1 / 1.15 : 1.15);
        }, { passive: false });
        canvas.addEventListener('keydown', event => {
            const moves = { ArrowLeft: [-0.17, 0], ArrowRight: [0.17, 0], ArrowUp: [0, -0.17], ArrowDown: [0, 0.17] };
            const move = moves[event.key];
            if (move) { this.yaw += move[0]; this.pitch += move[1]; }
            else if (['+', '='].includes(event.key)) this.adjustZoom(1.15);
            else if (event.key === '-') this.adjustZoom(1 / 1.15);
            else if (event.key === 'Home') this.reset();
            else return;
            event.preventDefault();
            this.draw();
        });
    }

    reset() { this.yaw = 0.35; this.pitch = 0.65; this.zoom = 1; }

    setView(bottom) {
        this.yaw = 0;
        this.pitch = bottom ? Math.PI : 0;
        this.draw();
    }

    adjustZoom(factor) {
        this.zoom = Math.max(0.35, Math.min(7, this.zoom * factor));
        this.draw();
    }

    setMesh(mesh) {
        this.mesh = mesh;
        this.draw();
    }

    draw() {
        const { canvas, ctx, mesh } = this;
        if (!canvas.clientWidth || !canvas.clientHeight) return;
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const width = Math.round(canvas.clientWidth * ratio), height = Math.round(canvas.clientHeight * ratio);
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        ctx.clearRect(0, 0, width, height);
        if (!mesh?.triangles.length) return;
        const points = mesh.triangles.flat();
        const limits = ['x', 'y', 'z'].map(axis => {
            let min = Infinity, max = -Infinity;
            for (const point of points) {
                min = Math.min(min, point[axis]);
                max = Math.max(max, point[axis]);
            }
            return { min, max, middle: (min + max) / 2, length: max - min };
        });
        const radius = Math.hypot(...limits.map(limit => limit.length));
        const scale = this.zoom * Math.min(width, height) * 0.93 / radius;
        const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
        const tilt = Math.cos(this.pitch), lift = Math.sin(this.pitch);
        const project = point => {
            const x = point.x - limits[0].middle, y = point.y - limits[1].middle, z = point.z - limits[2].middle;
            const u = x * cos - y * sin, v = x * sin + y * cos;
            return { x: width / 2 + u * scale, y: height / 2 - (v * tilt - z * lift) * scale, z: v * lift + z * tilt };
        };
        const faces = mesh.triangles.map(triangle => {
            const [a, b, c] = triangle.map(project);
            const u = { x: b.x - a.x, y: a.y - b.y, z: (b.z - a.z) * scale };
            const v = { x: c.x - a.x, y: a.y - c.y, z: (c.z - a.z) * scale };
            const nx = u.y * v.z - u.z * v.y, ny = u.z * v.x - u.x * v.z, nz = u.x * v.y - u.y * v.x;
            const light = (nx * -0.36 + ny * 0.23 + nz * 0.9) / Math.hypot(nx, ny, nz);
            const level = triangle[0].z;
            const recessed = level > limits[2].min && level < limits[2].max && triangle.every(point => point.z === level);
            return { a, b, c, depth: a.z + b.z + c.z, front: nz > 0, tone: 45 + 19 * light - (recessed ? 15 : 0) };
        }).filter(face => face.front).sort((a, b) => a.depth - b.depth);
        for (const { a, b, c, tone } of faces) {
            ctx.beginPath();
            ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y);
            ctx.closePath();
            ctx.fillStyle = `hsl(202 40% ${tone}%)`;
            ctx.strokeStyle = ctx.fillStyle;
            ctx.lineWidth = 0.6;
            ctx.stroke();
            ctx.fill();
        }
        canvas.setAttribute('aria-label', i18n.t('frame_view_title'));
    }
}
