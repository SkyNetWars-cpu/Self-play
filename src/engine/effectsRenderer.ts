import { DamageZone, VisualEffect } from '../types/game';

/**
 * Процедурные визуальные эффекты умений. Никаких внешних ассетов: всё рисуется на canvas
 * кривыми и частицами, а «случайность» частиц детерминирована по id эффекта, поэтому
 * кадры не мерцают и не зависят от частоты перерисовки.
 */

const TAU = Math.PI * 2;

/** Цвета умений по индексу в db.skills (используются эффектом SKILL_LEARN и панелью навыков). */
export const SKILL_COLORS: string[] = [
  '#B45309', // 0 Землетрясение
  '#EF4444', // 1 Сила титанов
  '#FB923C', // 2 Искра огня
  '#7DD3FC', // 3 Ледяная стрела
  '#38BDF8', // 4 Щит молний
  '#A5F3FC', // 5 Ледяное поле
  '#9CA3AF', // 6 Природная броня
  '#A78BFA', // 7 Скрытый потенциал
  '#F87171', // 8 Несокрушимая мощь
  '#4ADE80', // 9 Молниеносность
  '#60A5FA', // 10 Ясный разум
  '#22D3EE', // 11 Кровь мага
  '#F8FAFC', // 12 Танец клинка
];

function hashSeed(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Небольшой детерминированный генератор (mulberry32). */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const easeOut = (t: number): number => 1 - Math.pow(1 - t, 3);

function glow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, alpha: number): void {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.globalCompositeOperation = 'lighter';
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
  ctx.restore();
}

function ring(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  width: number,
  squash = 0.55
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.ellipse(x, y, r, r * squash, 0, 0, TAU);
  ctx.stroke();
}

function star(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, points: number, rot: number): void {
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const rr = i % 2 === 0 ? r : r * 0.38;
    const a = rot + (i * Math.PI) / points;
    const px = x + Math.cos(a) * rr;
    const py = y + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function sparks(
  ctx: CanvasRenderingContext2D,
  rng: () => number,
  x: number,
  y: number,
  count: number,
  dist: number,
  p: number,
  color: string,
  size = 2.2
): void {
  ctx.fillStyle = color;
  for (let i = 0; i < count; i++) {
    const a = rng() * TAU;
    const d = dist * (0.35 + 0.65 * rng()) * easeOut(p);
    const s = size * (1 - p) * (0.6 + rng() * 0.8);
    ctx.fillRect(x + Math.cos(a) * d - s / 2, y + Math.sin(a) * d * 0.8 - s / 2, s, s);
  }
}

function bolt(
  ctx: CanvasRenderingContext2D,
  rng: () => number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  jag: number
): void {
  const segs = 7;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  for (let i = 1; i < segs; i++) {
    const t = i / segs;
    ctx.lineTo(x0 + (x1 - x0) * t + (rng() - 0.5) * jag, y0 + (y1 - y0) * t + (rng() - 0.5) * jag * 0.4);
  }
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

/**
 * Рисует один эффект. (x, y) — центр эффекта в пикселях экрана, tile — размер тайла в пикселях.
 */
export function drawEffect(
  ctx: CanvasRenderingContext2D,
  fx: VisualEffect,
  x: number,
  y: number,
  tile: number,
  timeSec: number
): void {
  const p = 1 - fx.ttl / Math.max(0.01, fx.maxTtl); // 0 → 1
  const fade = Math.max(0, 1 - p);
  const rng = makeRng(hashSeed(fx.id));
  const R = fx.radius * tile;

  ctx.save();

  switch (fx.kind) {
    case 'SLASH': {
      // Взмах меча: три убывающих серпа вдоль направления удара.
      const a0 = fx.angle ?? 0;
      const sweep = easeOut(Math.min(1, p * 1.6));
      for (let k = 0; k < 3; k++) {
        const rr = 15 + k * 4 + p * 8;
        ctx.globalAlpha = fade * (1 - k * 0.28);
        ctx.strokeStyle = k === 0 ? '#FFFBEB' : k === 1 ? '#FDE68A' : '#F59E0B';
        ctx.lineWidth = 3.4 - k;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(x, y, rr, a0 - 1.15, a0 - 1.15 + 2.3 * sweep);
        ctx.stroke();
      }
      sparks(ctx, rng, x + Math.cos(a0) * 16, y + Math.sin(a0) * 16, 5, 16, p, '#FEF3C7', 2);
      break;
    }

    case 'AVALANCHE': {
      // Землетрясение: ударная волна, трещины и подлетающие камни.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 0.9, 'rgba(180,83,9,0.7)', 0.45 * fade);
      ring(ctx, x, y, R * easeOut(p), '#D97706', 4 * fade + 1);
      ring(ctx, x, y, R * easeOut(p) * 0.7, '#FDE68A', 2);
      ctx.strokeStyle = '#78350F';
      ctx.lineWidth = 2;
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * TAU + rng() * 0.4;
        const len = R * (0.5 + rng() * 0.5) * easeOut(Math.min(1, p * 1.5));
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + Math.cos(a) * len * 0.5 + (rng() - 0.5) * 6, y + Math.sin(a) * len * 0.5 * 0.55);
        ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len * 0.55);
        ctx.stroke();
      }
      for (let i = 0; i < 12; i++) {
        const a = rng() * TAU;
        const d = R * (0.3 + 0.7 * rng()) * easeOut(p);
        const lift = Math.sin(p * Math.PI) * (14 + rng() * 22);
        const s = 3 + rng() * 4;
        ctx.fillStyle = rng() > 0.5 ? '#92400E' : '#A16207';
        ctx.fillRect(x + Math.cos(a) * d, y + Math.sin(a) * d * 0.55 - lift, s, s);
      }
      break;
    }

    case 'FIRE_NOVA': {
      // Искра огня: вспышка, огненное кольцо, языки пламени и угли.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * (0.6 + p * 0.5), 'rgba(251,146,60,0.95)', 0.7 * fade);
      glow(ctx, x, y, R * 0.35 * (1 - p), 'rgba(254,240,138,1)', 0.9);
      ring(ctx, x, y, R * easeOut(p), '#F97316', 5 * fade + 1.5);
      ring(ctx, x, y, R * easeOut(p) * 0.82, '#FDE047', 2.2);
      for (let i = 0; i < 14; i++) {
        const a = (i / 14) * TAU + rng() * 0.3;
        const d = R * easeOut(p) * (0.75 + rng() * 0.3);
        const px = x + Math.cos(a) * d;
        const py = y + Math.sin(a) * d * 0.6;
        const h = (10 + rng() * 14) * fade;
        const g = ctx.createLinearGradient(px, py, px, py - h);
        g.addColorStop(0, 'rgba(251,146,60,0.95)');
        g.addColorStop(1, 'rgba(239,68,68,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(px - 3, py);
        ctx.quadraticCurveTo(px, py - h * 1.1, px + 3, py);
        ctx.fill();
      }
      sparks(ctx, rng, x, y, 14, R * 1.1, p, '#FDE68A', 2.6);
      break;
    }

    case 'ICE_LANCE': {
      // Ледяная стрела: копьё летит от героя вдоль линии, оставляя морозный след.
      const a = fx.angle ?? 0;
      const total = fx.radius * tile;
      const head = total * easeOut(Math.min(1, p * 1.7));
      const tailLen = Math.min(head, 70);
      const hx = x + Math.cos(a) * head;
      const hy = y + Math.sin(a) * head;
      const tx = x + Math.cos(a) * (head - tailLen);
      const ty = y + Math.sin(a) * (head - tailLen);
      ctx.globalAlpha = Math.min(1, fade * 1.6);
      // след
      const trail = ctx.createLinearGradient(tx, ty, hx, hy);
      trail.addColorStop(0, 'rgba(125,211,252,0)');
      trail.addColorStop(1, 'rgba(186,230,253,0.85)');
      ctx.strokeStyle = trail;
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(hx, hy);
      ctx.stroke();
      // наконечник-кристалл
      ctx.translate(hx, hy);
      ctx.rotate(a);
      ctx.fillStyle = '#E0F2FE';
      ctx.strokeStyle = '#38BDF8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(14, 0);
      ctx.lineTo(0, -5);
      ctx.lineTo(-10, 0);
      ctx.lineTo(0, 5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.rotate(-a);
      ctx.translate(-hx, -hy);
      glow(ctx, hx, hy, 24, 'rgba(125,211,252,0.9)', 0.8);
      // морозные осколки по ходу
      ctx.fillStyle = '#BAE6FD';
      for (let i = 0; i < 12; i++) {
        const t = rng() * head;
        const off = (rng() - 0.5) * 16 * (1 - p * 0.5);
        const sx = x + Math.cos(a) * t - Math.sin(a) * off;
        const sy = y + Math.sin(a) * t + Math.cos(a) * off;
        const s = 1.6 + rng() * 2.4;
        ctx.fillRect(sx - s / 2, sy - s / 2, s, s);
      }
      break;
    }

    case 'LIGHTNING': {
      // Удар молнии с неба в цель + вспышка.
      ctx.globalAlpha = fade;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let i = 0; i < 2; i++) {
        ctx.strokeStyle = i === 0 ? 'rgba(56,189,248,0.8)' : '#F0F9FF';
        ctx.lineWidth = i === 0 ? 5 : 2;
        bolt(ctx, makeRng(hashSeed(fx.id) + Math.floor(p * 6)), x + (rng() - 0.5) * 10, y - 70, x, y, 18);
      }
      glow(ctx, x, y, R * 1.2, 'rgba(125,211,252,0.9)', 0.8 * fade);
      ring(ctx, x, y, R * easeOut(p) + 6, '#7DD3FC', 2);
      sparks(ctx, rng, x, y, 8, 26, p, '#E0F2FE', 2.4);
      break;
    }

    case 'BLIZZARD': {
      // Ледяной взрыв: морозное кольцо, вихрь снежинок, осколки льда.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R, 'rgba(125,211,252,0.55)', 0.6 * fade);
      ring(ctx, x, y, R * easeOut(p), '#BAE6FD', 3.5 * fade + 1);
      ring(ctx, x, y, R * easeOut(p) * 0.6, '#38BDF8', 2);
      ctx.fillStyle = '#F0F9FF';
      for (let i = 0; i < 26; i++) {
        const a0 = rng() * TAU;
        const d0 = R * (0.15 + 0.85 * rng());
        const a = a0 + p * 2.2;
        const fall = p * 22 * (0.5 + rng());
        const s = 1.6 + rng() * 2.4;
        ctx.fillRect(x + Math.cos(a) * d0, y + Math.sin(a) * d0 * 0.55 - 16 + fall, s, s);
      }
      for (let i = 0; i < 7; i++) {
        const a = rng() * TAU;
        const d = R * (0.3 + 0.6 * rng()) * easeOut(p);
        ctx.fillStyle = 'rgba(186,230,253,0.9)';
        ctx.save();
        ctx.translate(x + Math.cos(a) * d, y + Math.sin(a) * d * 0.55);
        ctx.rotate(a);
        ctx.beginPath();
        ctx.moveTo(0, -6);
        ctx.lineTo(2.5, 0);
        ctx.lineTo(0, 6);
        ctx.lineTo(-2.5, 0);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      break;
    }

    case 'HEAL': {
      // Зелье здоровья: поднимающиеся зелёные кресты.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.4, 'rgba(52,211,153,0.8)', 0.5 * fade);
      for (let i = 0; i < 7; i++) {
        const ox = (rng() - 0.5) * 30;
        const rise = easeOut(p) * (22 + rng() * 22);
        const s = 4 + rng() * 3;
        const cx = x + ox;
        const cy = y + 4 - rise;
        ctx.fillStyle = '#6EE7B7';
        ctx.fillRect(cx - s / 2, cy - s / 6, s, s / 3);
        ctx.fillRect(cx - s / 6, cy - s / 2, s / 3, s);
      }
      ring(ctx, x, y + 8, 10 + p * 16, '#34D399', 2);
      break;
    }

    case 'MANA': {
      // Зелье маны: спираль синих искр.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.4, 'rgba(96,165,250,0.85)', 0.5 * fade);
      for (let i = 0; i < 14; i++) {
        const t = (i / 14 + p) % 1;
        const a = t * TAU * 2 + i;
        const rr = 14 * (1 - t * 0.4);
        const s = 2.4 + rng() * 1.8;
        ctx.fillStyle = i % 2 ? '#BFDBFE' : '#60A5FA';
        ctx.fillRect(x + Math.cos(a) * rr - s / 2, y + 6 - t * 38 + Math.sin(a) * rr * 0.4 - s / 2, s, s);
      }
      ring(ctx, x, y + 8, 10 + p * 14, '#60A5FA', 2);
      break;
    }

    case 'TITAN': {
      // Сила титанов: огненное кольцо, столб силы и уходящие вверх искры.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.3, 'rgba(239,68,68,0.9)', 0.65 * fade);
      ring(ctx, x, y + 8, R * 0.6 * (0.6 + easeOut(p) * 0.8), '#F97316', 4 * fade + 1);
      ring(ctx, x, y + 8, R * 0.4 * (0.6 + easeOut(p) * 0.8), '#FDE047', 2);
      const g = ctx.createLinearGradient(x, y + 10, x, y - 60);
      g.addColorStop(0, 'rgba(239,68,68,0.55)');
      g.addColorStop(1, 'rgba(239,68,68,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x - 14 * (1 - p * 0.5), y - 60, 28 * (1 - p * 0.5), 70);
      for (let i = 0; i < 12; i++) {
        const ox = (rng() - 0.5) * 26;
        const rise = easeOut(p) * (20 + rng() * 50);
        const s = 2 + rng() * 2.5;
        ctx.fillStyle = rng() > 0.4 ? '#FDBA74' : '#FCA5A5';
        ctx.fillRect(x + ox, y - rise, s, s);
      }
      break;
    }

    case 'SHIELD_ON': {
      // Включение щита молний: ударные кольца и сходящиеся разряды.
      ctx.globalAlpha = fade;
      glow(ctx, x, y - 4, R, 'rgba(56,189,248,0.8)', 0.6 * fade);
      ring(ctx, x, y - 4, 10 + easeOut(p) * 22, '#7DD3FC', 3, 1);
      ring(ctx, x, y - 4, 6 + easeOut(p) * 14, '#E0F2FE', 1.6, 1);
      ctx.strokeStyle = '#E0F2FE';
      ctx.lineWidth = 1.6;
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * TAU + rng();
        const d0 = 34 * (1 - p);
        bolt(ctx, makeRng(hashSeed(fx.id) + i + Math.floor(p * 8)), x + Math.cos(a) * d0, y - 4 + Math.sin(a) * d0, x + Math.cos(a) * 12, y - 4 + Math.sin(a) * 12, 8);
      }
      break;
    }

    case 'SHIELD_OFF': {
      ctx.globalAlpha = fade * 0.8;
      ring(ctx, x, y - 4, 24 - easeOut(p) * 14, '#64748B', 2, 1);
      sparks(ctx, rng, x, y - 4, 10, 26, p, '#94A3B8', 2);
      break;
    }

    case 'HIT_SPARK': {
      // Искры удара: направленный веер от цели.
      const a = fx.angle ?? 0;
      const base = fx.variant === 1 ? '#BAE6FD' : '#FEF3C7';
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 0.9, fx.variant === 1 ? 'rgba(125,211,252,0.9)' : 'rgba(253,224,71,0.9)', 0.6 * fade);
      ctx.strokeStyle = base;
      ctx.lineWidth = 1.8;
      ctx.lineCap = 'round';
      for (let i = 0; i < 6; i++) {
        const aa = a + (rng() - 0.5) * 2.0;
        const d1 = R * (0.4 + rng() * 0.8) * easeOut(p);
        const d0 = d1 * 0.45;
        ctx.beginPath();
        ctx.moveTo(x + Math.cos(aa) * d0, y + Math.sin(aa) * d0);
        ctx.lineTo(x + Math.cos(aa) * d1, y + Math.sin(aa) * d1);
        ctx.stroke();
      }
      break;
    }

    case 'CRIT_BURST': {
      // Критический удар: звезда и золотое кольцо.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.6, 'rgba(251,191,36,0.95)', 0.8 * fade);
      ctx.fillStyle = '#FFFBEB';
      star(ctx, x, y, R * (0.55 + 0.7 * easeOut(p)), 8, p * 1.2);
      ctx.fill();
      ctx.fillStyle = '#F59E0B';
      star(ctx, x, y, R * (0.3 + 0.4 * easeOut(p)), 8, -p);
      ctx.fill();
      ring(ctx, x, y, R * 1.4 * easeOut(p), '#FBBF24', 2.4, 1);
      sparks(ctx, rng, x, y, 10, R * 1.8, p, '#FDE68A', 2.6);
      break;
    }

    case 'PORTAL': {
      // Прибытие через портал: сходящиеся фиолетовые кольца и мерцание.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.4, 'rgba(167,139,250,0.9)', 0.7 * fade);
      for (let k = 0; k < 3; k++) {
        const t = Math.max(0, p - k * 0.12);
        ring(ctx, x, y + 6, R * (1.2 - t) + 4, k === 1 ? '#E9D5FF' : '#A78BFA', 2.6 - k * 0.6);
      }
      for (let i = 0; i < 16; i++) {
        const a = rng() * TAU + p * 3;
        const d = R * (1.1 - p) * (0.5 + rng() * 0.6);
        const s = 2 + rng() * 2;
        ctx.fillStyle = '#DDD6FE';
        ctx.fillRect(x + Math.cos(a) * d, y + 6 + Math.sin(a) * d * 0.5 - s / 2, s, s);
      }
      break;
    }

    case 'SKILL_LEARN': {
      // Изучение навыка: столб света цвета умения, кольца и поднимающиеся руны-искры.
      const col = SKILL_COLORS[fx.variant ?? 0] || '#FBBF24';
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.2, col, 0.5 * fade);
      const g = ctx.createLinearGradient(x, y + 8, x, y - 70);
      g.addColorStop(0, col);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.save();
      ctx.globalAlpha *= 0.35;
      ctx.fillStyle = g;
      ctx.fillRect(x - 12, y - 70, 24, 80);
      ctx.restore();
      ring(ctx, x, y + 8, 8 + easeOut(p) * 26, col, 2.4);
      ring(ctx, x, y + 8, 4 + easeOut(p) * 16, '#FFFFFF', 1.4);
      for (let i = 0; i < 10; i++) {
        const ox = (rng() - 0.5) * 30;
        const rise = easeOut(p) * (24 + rng() * 40);
        const s = 2.4 + rng() * 2.4;
        ctx.fillStyle = i % 3 === 0 ? '#FFFFFF' : col;
        ctx.save();
        ctx.translate(x + ox, y - rise);
        ctx.rotate(Math.PI / 4);
        ctx.fillRect(-s / 2, -s / 2, s, s);
        ctx.restore();
      }
      break;
    }

    case 'LEVEL_UP': {
      // Новый уровень: золотой столб света, расходящиеся кольца и звёзды.
      ctx.globalAlpha = fade;
      glow(ctx, x, y, R * 1.6, 'rgba(251,191,36,0.9)', 0.6 * fade);
      const g = ctx.createLinearGradient(x, y + 10, x, y - 90);
      g.addColorStop(0, 'rgba(253,224,71,0.8)');
      g.addColorStop(1, 'rgba(253,224,71,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x - 16 * (1 - p * 0.4), y - 90, 32 * (1 - p * 0.4), 100);
      ring(ctx, x, y + 8, 10 + easeOut(p) * 34, '#FBBF24', 3 * fade + 1);
      ring(ctx, x, y + 8, 6 + easeOut(p) * 22, '#FEF3C7', 1.6);
      ctx.fillStyle = '#FEF08A';
      for (let i = 0; i < 9; i++) {
        const ox = (rng() - 0.5) * 40;
        const rise = easeOut(p) * (30 + rng() * 55);
        star(ctx, x + ox, y - rise, 3 + rng() * 3, 4, timeSec * 2 + i);
        ctx.fill();
      }
      break;
    }

    default:
      break;
  }

  ctx.restore();
}

/**
 * Постоянная зона «Ледяное поле»: пульсирующий морозный круг с падающим снегом и ледяными шипами.
 * Видна всё время действия (в отличие от разовых вспышек-тиков).
 */
export function drawZone(
  ctx: CanvasRenderingContext2D,
  zone: DamageZone,
  x: number,
  y: number,
  tile: number,
  timeSec: number
): void {
  const R = zone.radius * tile;
  const life = Math.min(1, zone.ttl / 0.6); // плавное исчезновение в последние 0.6 с
  const appear = Math.min(1, (5.0 - zone.ttl) / 0.35 + 0.05);
  const rng = makeRng(hashSeed(zone.id));
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, life)) * appear;

  const g = ctx.createRadialGradient(x, y, R * 0.1, x, y, R);
  g.addColorStop(0, 'rgba(186,230,253,0.30)');
  g.addColorStop(0.7, 'rgba(56,189,248,0.18)');
  g.addColorStop(1, 'rgba(56,189,248,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.ellipse(x, y, R, R * 0.62, 0, 0, TAU);
  ctx.fill();

  const pulse = 0.5 + 0.5 * Math.sin(timeSec * 5);
  ring(ctx, x, y, R * (0.96 + 0.03 * pulse), 'rgba(186,230,253,0.85)', 2.2, 0.62);
  ring(ctx, x, y, R * 0.7, 'rgba(125,211,252,0.35)', 1.2, 0.62);

  // Ледяные шипы по периметру.
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * TAU + rng() * 0.3;
    const sx = x + Math.cos(a) * R * 0.92;
    const sy = y + Math.sin(a) * R * 0.92 * 0.62;
    const h = 7 + rng() * 9 + pulse * 2;
    ctx.fillStyle = 'rgba(224,242,254,0.85)';
    ctx.beginPath();
    ctx.moveTo(sx - 2.5, sy);
    ctx.lineTo(sx, sy - h);
    ctx.lineTo(sx + 2.5, sy);
    ctx.closePath();
    ctx.fill();
  }

  // Снег, падающий внутри зоны.
  ctx.fillStyle = '#F0F9FF';
  for (let i = 0; i < 34; i++) {
    const a = rng() * TAU;
    const d = Math.sqrt(rng()) * R * 0.92;
    const speed = 22 + rng() * 26;
    const fall = (timeSec * speed + rng() * 60) % 46;
    const s = 1.4 + rng() * 2;
    ctx.fillRect(x + Math.cos(a) * d + Math.sin(timeSec * 2 + i) * 3, y + Math.sin(a) * d * 0.62 - 40 + fall, s, s);
  }
  ctx.restore();
}

/**
 * Орбитальные искры вокруг героя, пока включён «Щит молний».
 */
export function drawShieldOrbit(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  timeSec: number
): void {
  ctx.save();
  ctx.lineCap = 'round';
  glow(ctx, x, y - 3, 30, 'rgba(56,189,248,0.7)', 0.28 + 0.1 * Math.sin(timeSec * 6));
  ctx.strokeStyle = 'rgba(125,211,252,0.55)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.ellipse(x, y - 3, 21, 17, 0, 0, TAU);
  ctx.stroke();
  for (let i = 0; i < 3; i++) {
    const a = timeSec * 3.2 + (i * TAU) / 3;
    const ox = x + Math.cos(a) * 21;
    const oy = y - 3 + Math.sin(a) * 17;
    glow(ctx, ox, oy, 9, 'rgba(224,242,254,1)', 0.95);
    ctx.fillStyle = '#F0F9FF';
    ctx.fillRect(ox - 1.5, oy - 1.5, 3, 3);
  }
  // редкие дуги между орбитами
  const flick = Math.floor(timeSec * 9);
  const r = makeRng(flick * 7919);
  if (r() > 0.55) {
    ctx.strokeStyle = 'rgba(224,242,254,0.9)';
    ctx.lineWidth = 1.3;
    const a1 = r() * TAU;
    const a2 = a1 + 1 + r();
    bolt(ctx, r, x + Math.cos(a1) * 21, y - 3 + Math.sin(a1) * 17, x + Math.cos(a2) * 21, y - 3 + Math.sin(a2) * 17, 7);
  }
  ctx.restore();
}

/**
 * Аура «Силы титанов»: пульсирующее красное свечение и поднимающиеся искры вокруг героя.
 */
export function drawTitanAura(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  timeSec: number,
  remaining: number
): void {
  const intensity = Math.min(1, remaining / 2);
  ctx.save();
  ctx.globalAlpha = intensity;
  glow(ctx, x, y - 4, 34 + 4 * Math.sin(timeSec * 7), 'rgba(239,68,68,0.9)', 0.38);
  ring(ctx, x, y + 9, 16 + 2 * Math.sin(timeSec * 5), 'rgba(251,146,60,0.9)', 2, 0.4);
  for (let i = 0; i < 7; i++) {
    const t = (timeSec * 0.9 + i / 7) % 1;
    const ox = Math.sin(i * 12.9 + timeSec) * 11;
    ctx.fillStyle = i % 2 ? '#FDBA74' : '#FCA5A5';
    ctx.globalAlpha = intensity * (1 - t);
    ctx.fillRect(x + ox, y + 6 - t * 36, 2.4, 2.4);
  }
  ctx.restore();
}
