import { AtlasData } from '../types/game';

// Per-sprite Scale2x (EPX) HD Upscaler with strict chroma-key & alpha-fringe cleanup

const rawImages = new Map<number, HTMLImageElement | 'loading' | 'error'>();
const cleanSheetCache = new Map<number, HTMLCanvasElement>();
const hdSpriteCache = new Map<number, HTMLCanvasElement>();
const patternCache = new Map<string, CanvasPattern | null>();

export const HD_SCALE = 2;

function getCleanSheet(imgId: number): HTMLCanvasElement | null {
  const cached = cleanSheetCache.get(imgId);
  if (cached) return cached;

  const raw = rawImages.get(imgId);
  if (raw instanceof HTMLImageElement && raw.complete && raw.naturalWidth > 0) {
    const w = raw.naturalWidth;
    const h = raw.naturalHeight;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(raw, 0, 0);
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const a = d[i + 3];

      // Strip J2ME magenta chroma key (#FF00FF) used on weapon/slash sheets (img_038, 039, 040)
      const isMagenta = r >= 240 && g <= 20 && b >= 240;
      if (a < 24 || isMagenta) {
        d[i] = 0;
        d[i + 1] = 0;
        d[i + 2] = 0;
        d[i + 3] = 0;
      } else {
        d[i + 3] = 255;
      }
    }

    ctx.putImageData(imgData, 0, 0);
    cleanSheetCache.set(imgId, c);
    return c;
  }

  if (raw === 'loading' || raw === 'error') return null;

  rawImages.set(imgId, 'loading');
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    rawImages.set(imgId, img);
  };
  img.onerror = () => {
    rawImages.set(imgId, 'error');
  };
  img.src = `/game/imgs/img_${String(imgId).padStart(3, '0')}.png`;
  return null;
}

function applyScale2xRgba(srcData: ImageData, w: number, h: number): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = w * 2;
  out.height = h * 2;
  const outCtx = out.getContext('2d');
  if (!outCtx) return out;

  const dstData = outCtx.createImageData(w * 2, h * 2);
  const s = srcData.data;
  const d = dstData.data;

  const idx = (x: number, y: number) => (y * w + x) * 4;
  const samePixel = (i1: number, i2: number) => {
    const a1 = s[i1 + 3];
    const a2 = s[i2 + 3];
    if (a1 === 0 && a2 === 0) return true;
    if (a1 !== a2) return false;
    return s[i1] === s[i2] && s[i1 + 1] === s[i2 + 1] && s[i1 + 2] === s[i2 + 2];
  };

  const writeDst = (dx: number, dy: number, si: number) => {
    const di = (dy * w * 2 + dx) * 4;
    d[di] = s[si];
    d[di + 1] = s[si + 1];
    d[di + 2] = s[si + 2];
    d[di + 3] = s[si + 3];
  };

  for (let y = 0; y < h; y++) {
    const ym1 = y > 0 ? y - 1 : y;
    const yp1 = y < h - 1 ? y + 1 : y;
    for (let x = 0; x < w; x++) {
      const xm1 = x > 0 ? x - 1 : x;
      const xp1 = x < w - 1 ? x + 1 : x;

      const P = idx(x, y);
      const A = idx(x, ym1);
      const B = idx(xp1, y);
      const C = idx(xm1, y);
      const D = idx(x, yp1);

      let E0 = P;
      let E1 = P;
      let E2 = P;
      let E3 = P;

      if (!samePixel(C, B) && !samePixel(A, D)) {
        if (samePixel(C, A)) E0 = A;
        if (samePixel(A, B)) E1 = B;
        if (samePixel(D, C)) E2 = C;
        if (samePixel(B, D)) E3 = D;
      }

      writeDst(x * 2, y * 2, E0);
      writeDst(x * 2 + 1, y * 2, E1);
      writeDst(x * 2, y * 2 + 1, E2);
      writeDst(x * 2 + 1, y * 2 + 1, E3);
    }
  }

  outCtx.putImageData(dstData, 0, 0);
  return out;
}

// Crop each sprite individually before Scale2x so neighboring sprites never bleed across boundaries
export function getHdSpriteCanvas(atlas: AtlasData, spriteIdx: number): HTMLCanvasElement | null {
  const ready = hdSpriteCache.get(spriteIdx);
  if (ready) return ready;

  const sp = atlas.sprites[spriteIdx];
  if (!sp) return null;
  const [imgId, sx, sy, , w, h] = sp;
  if (sx < 0 || sy < 0 || w <= 0 || h <= 0) return null;

  const sheet = getCleanSheet(imgId);
  if (!sheet) return null;
  const cw = Math.min(w, sheet.width - sx);
  const ch = Math.min(h, sheet.height - sy);
  if (cw <= 0 || ch <= 0) return null;

  const tmp = document.createElement('canvas');
  tmp.width = cw;
  tmp.height = ch;
  const tctx = tmp.getContext('2d');
  if (!tctx) return null;
  tctx.drawImage(sheet, sx, sy, cw, ch, 0, 0, cw, ch);

  const srcData = tctx.getImageData(0, 0, cw, ch);
  const hd = applyScale2xRgba(srcData, cw, ch);
  hdSpriteCache.set(spriteIdx, hd);
  return hd;
}

export function getGroundDetailPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  if (patternCache.has('detail')) return patternCache.get('detail') ?? null;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  if (!g) return null;

  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < 120; i++) {
    const x = Math.floor(rand() * 64);
    const y = Math.floor(rand() * 64);
    g.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.028)' : 'rgba(0,0,0,0.038)';
    g.fillRect(x, y, rand() > 0.7 ? 2 : 1, 1);
  }

  const pat = ctx.createPattern(c, 'repeat');
  patternCache.set('detail', pat);
  return pat;
}
