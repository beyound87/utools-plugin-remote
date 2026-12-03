// 白板标注的笔迹绘制（控制端预览与被控端标注层共用，保证两边画出来一样）
export const INK_SHAPES = ['pen', 'arrow', 'rect', 'laser', 'text'];
/** 文字标注最多字数 */
export const INK_TEXT_MAX = 60;

/** 文字标注内容：去掉控制字符与换行，限制长度 */
export function cleanInkText(text) {
    return typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, INK_TEXT_MAX) : '';
}
/** 激光笔：停笔后这么久自动消失 */
export const LASER_MS = 1200;

/**
 * @param {CanvasRenderingContext2D} g
 * @param {{shape?: string, color: string, pts: number[][]}} s 坐标为 0~1
 * @param {number} width 画布宽（像素）
 * @param {number} height 画布高（像素）
 * @param {number} lineWidth 线宽（像素）
 */
export function drawInk(g, s, width, height, lineWidth) {
    if (!s.pts?.length) return;
    if (s.shape === 'text') {
        if (!s.text) return;
        // 字号随画面高度变化，两边看起来一样大；深色描边保证在任何背景上都看得清
        const size = Math.max(14, Math.round(height * 0.03));
        const [x, y] = [s.pts[0][0] * width, s.pts[0][1] * height];
        g.font = `600 ${size}px "Microsoft YaHei", "PingFang SC", sans-serif`;
        g.textBaseline = 'middle';
        g.shadowBlur = 0;
        g.shadowColor = 'transparent';
        g.lineJoin = 'round';
        g.lineWidth = Math.max(2, size / 5);
        g.strokeStyle = 'rgba(0,0,0,0.6)';
        g.strokeText(s.text, x, y);
        g.fillStyle = s.color;
        g.fillText(s.text, x, y);
        return;
    }
    g.strokeStyle = s.color;
    g.lineWidth = s.shape === 'laser' ? lineWidth * 1.6 : lineWidth;
    g.shadowColor = s.shape === 'laser' ? s.color : 'transparent';
    g.shadowBlur = s.shape === 'laser' ? lineWidth * 3 : 0;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const P = ([x, y]) => [x * width, y * height];
    g.beginPath();
    if (s.shape === 'rect' && s.pts.length >= 2) {
        const [a, b] = [P(s.pts[0]), P(s.pts[s.pts.length - 1])];
        g.rect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
    } else if (s.shape === 'arrow' && s.pts.length >= 2) {
        const [a, b] = [P(s.pts[0]), P(s.pts[s.pts.length - 1])];
        const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const head = Math.max(10, lineWidth * 4);
        g.moveTo(a[0], a[1]);
        g.lineTo(b[0], b[1]);
        g.moveTo(b[0], b[1]);
        g.lineTo(b[0] - head * Math.cos(angle - Math.PI / 7), b[1] - head * Math.sin(angle - Math.PI / 7));
        g.moveTo(b[0], b[1]);
        g.lineTo(b[0] - head * Math.cos(angle + Math.PI / 7), b[1] - head * Math.sin(angle + Math.PI / 7));
    } else {
        const first = P(s.pts[0]);
        g.moveTo(first[0], first[1]);
        for (const p of s.pts.slice(1)) g.lineTo(...P(p));
        if (s.pts.length === 1) g.lineTo(first[0] + 0.5, first[1]);
    }
    g.stroke();
}
