// 每块屏单独窗口：从“多屏同时看”的合成画面里只显示某一块屏（裁切 + 遮住其余部分）
// 视频元素按合成画面的比例放大并平移，让目标屏刚好铺进容器；clip-path 同时裁掉显示和点击区域，
// 因此输入坐标仍按整幅合成画面换算（与被控端的坐标系一致），不需要另做映射。

/**
 * @param {{w: number, h: number}} box 容器尺寸
 * @param {{w: number, h: number}} video 合成画面尺寸（videoWidth / videoHeight）
 * @param {{x: number, y: number, w: number, h: number}} rect 目标屏在合成画面中的位置（0~1）
 */
export function cropStyle(box, video, rect) {
    if (!box?.w || !box?.h || !video?.w || !video?.h || !rect?.w || !rect?.h) return null;
    const cw = rect.w * video.w;
    const ch = rect.h * video.h;
    const s = Math.min(box.w / cw, box.h / ch);
    const W = video.w * s;
    const H = video.h * s;
    const ox = (box.w - cw * s) / 2;
    const oy = (box.h - ch * s) / 2;
    const top = rect.y * H;
    const left = rect.x * W;
    const right = W - (rect.x + rect.w) * W;
    const bottom = H - (rect.y + rect.h) * H;
    return {
        position: 'absolute',
        left: `${ox - left}px`,
        top: `${oy - top}px`,
        width: `${W}px`,
        height: `${H}px`,
        maxWidth: 'none',
        maxHeight: 'none',
        objectFit: 'fill',
        clipPath: `inset(${top}px ${right}px ${bottom}px ${left}px)`
    };
}
