const marks = [
  [0.514, 0.514],
  [0.555, 0.628],
  [0.617, 0.747],
  [0.81, 0.59],
  [0.884, 0.628],
  [0.946, 0.462],
  [0.784, 0.777],
  [0.449, 0.666],
  [0.383, 0.635],
  [0.47, 0.766],
  [0.737, 0.704],
  [0.717, 0.576],
] as const;
interface Box {
  x: number;
  y: number;
  index: number;
  label: string;
  until: number;
}

export function tracking(canvas: HTMLCanvasElement) {
  const pen = canvas.getContext("2d");
  const patch = document.createElement("canvas");
  patch.width = patch.height = 5;
  const sample = patch.getContext("2d");
  let last = -100,
    boxes: Box[] = [],
    size = "";
  return (
    source: HTMLVideoElement | HTMLImageElement,
    time: number,
    mobile: boolean,
    still: boolean,
  ) => {
    if (!pen || !sample) return;
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    const nextSize = String(w) + "x" + String(h);
    if (nextSize !== size) {
      size = nextSize;
      boxes = [];
      const d = Math.min(2, devicePixelRatio);
      canvas.width = w * d;
      canvas.height = h * d;
      pen.setTransform(d, 0, 0, d, 0, 0);
    } else if (time - last < 40 || (still && boxes.length)) return;
    last = time;
    const scale = Math.max(w / 1280, h / 720);
    const dx = (w - 1280 * scale) * (mobile ? 0.84 : 0.6),
      dy = (h - 720 * scale) * 0.42;
    const side = Math.max(34, Math.min(68, w * 0.042));
    const points = marks
      .map(([u, v], index) => ({ x: dx + 1280 * u * scale, y: dy + 720 * v * scale, index }))
      .filter(({ x, y }) => x > side && x < w - side && y > side && y < h * 0.81);
    const count = Math.min(points.length, mobile ? 3 : 7);
    for (let i = 0; i < count; i++) {
      const old = boxes[i];
      if (old && old.until > time) continue;
      const choices = points.filter((p) => !boxes.some((b) => b.index === p.index));
      const p = choices[Math.floor(Math.random() * choices.length)];
      if (p)
        boxes[i] = {
          ...p,
          x: p.x + (Math.random() - 0.5) * 12,
          y: p.y + (Math.random() - 0.5) * 12,
          label: (0.3 + 2.3 * Math.random()).toFixed(4),
          until: time + 350 + 1150 * Math.random(),
        };
    }
    pen.clearRect(0, 0, w, h);
    pen.strokeStyle = "rgba(255,255,255,.6)";
    for (const [i, j] of [
      [0, 3],
      [1, 4],
      [2, 5],
      [3, 6],
    ] as const) {
      const a = boxes[i],
        b = boxes[j];
      if (!a || !b) continue;
      pen.beginPath();
      pen.moveTo(a.x, a.y);
      pen.lineTo(b.x, b.y);
      pen.stroke();
    }
    const sw = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
    const ratio = sw / (1280 * scale);
    for (const b of boxes) {
      const x = b.x - side / 2,
        y = b.y - side / 2;
      sample.drawImage(
        source,
        (x - dx) * ratio,
        (y - dy) * ratio,
        side * ratio,
        side * ratio,
        0,
        0,
        5,
        5,
      );
      pen.imageSmoothingEnabled = false;
      pen.drawImage(patch, x, y, side, side);
      pen.fillStyle = "rgba(255,255,255,.13)";
      pen.fillRect(x, y, side, side);
      pen.strokeStyle = pen.fillStyle = "white";
      pen.strokeRect(x, y, side, side);
      pen.textAlign = "center";
      pen.font = "600 " + String(Math.max(8, side * 0.18)) + "px sans-serif";
      pen.fillText(b.label, b.x, b.y + 3, side - 3);
    }
  };
}
