import React, { useEffect, useRef, useState } from 'react';
import { getGroundDetailPattern, getHdSpriteCanvas, HD_SCALE } from '../engine/hdTextures';
import { AtlasData, Direction, MapData, SimulationState } from '../types/game';

interface GameCanvasProps {
  state: SimulationState;
  atlas: AtlasData;
  maps: MapData[];
  renderTick: number;
}

// 1:1 native Scale2x HD tile size (16px * 2 = 32px) gives a wide tactical RPG field of view
const TILE_PX = 32;
const TILE_SCALE = TILE_PX / 16; // 2x
const ACTOR_SCALE = 1.75;

// Verified from atlas.json: actor 34 animation direction offsets are +0=DOWN, +1=RIGHT, +2=UP, +3=LEFT
const HERO_DIR_OFFSET: Record<Direction, number> = {
  2: 0, // DOWN
  3: 1, // RIGHT
  0: 2, // UP
  1: 3, // LEFT
};

// Ground aura ring sprites on img_156 (excludes 378 which is the hero head sprite on img_036)
const BUFF_AURA_SPRITES = new Set([370, 371, 372, 373, 374, 375, 376, 377, 379, 380, 382, 383, 388, 390]);

function drawHdAtlasSprite(
  ctx: CanvasRenderingContext2D,
  atlas: AtlasData,
  spriteIdx: number,
  destX: number,
  destY: number,
  scale: number
): boolean {
  const sp = atlas.sprites[spriteIdx];
  if (!sp) return false;
  const [, , , tr, w, h] = sp;
  const hdSprite = getHdSpriteCanvas(atlas, spriteIdx);
  if (!hdSprite) return false;

  const sw = w * HD_SCALE;
  const sh = h * HD_SCALE;
  const dw = Math.round(w * scale);
  const dh = Math.round(h * scale);

  if (tr === 0) {
    ctx.drawImage(hdSprite, 0, 0, sw, sh, Math.round(destX), Math.round(destY), dw, dh);
    return true;
  }

  // Exact J2ME transform table decoded from zjq/l.class bytecode:
  // 1 -> ROT270, 2 -> ROT180, 3 -> ROT90, 4 -> MIRROR (flip X), 5 -> MIRROR_ROT180 (flip Y)
  ctx.save();
  ctx.translate(Math.round(destX + dw / 2), Math.round(destY + dh / 2));
  switch (tr) {
    case 1:
      ctx.rotate(-Math.PI / 2);
      break;
    case 2:
      ctx.rotate(Math.PI);
      break;
    case 3:
      ctx.rotate(Math.PI / 2);
      break;
    case 4:
      ctx.scale(-1, 1);
      break;
    case 5:
      ctx.scale(1, -1);
      break;
    default:
      break;
  }
  ctx.drawImage(hdSprite, 0, 0, sw, sh, Math.floor(-dw / 2), Math.floor(-dh / 2), dw, dh);
  ctx.restore();
  return true;
}

function drawCompositeActor(
  ctx: CanvasRenderingContext2D,
  atlas: AtlasData,
  actorId: number,
  stateIdx: number,
  frameTick: number,
  centerX: number,
  centerY: number,
  scale: number,
  showBuffSparkles = false
): boolean {
  const actorStates = atlas.actors[actorId];
  if (!actorStates || actorStates.length === 0) return false;
  const safeState = actorStates[stateIdx % actorStates.length] || actorStates[0];
  if (!safeState || safeState.length === 0) return false;
  const compId = safeState[Math.floor(frameTick) % safeState.length];
  const comp = atlas.composites[compId];
  if (!comp || comp.length === 0) return false;

  let drewParts = 0;
  for (const [spIdx, dx, dy] of comp) {
    if (Math.abs(dx) > 220 || Math.abs(dy) > 220) continue;
    if (!showBuffSparkles && actorId === 34 && BUFF_AURA_SPRITES.has(spIdx)) continue;
    const sp = atlas.sprites[spIdx];
    if (!sp) continue;
    const px = centerX + dx * scale - (sp[4] * scale) / 2;
    const py = centerY + dy * scale - (sp[5] * scale) / 2;
    if (drawHdAtlasSprite(ctx, atlas, spIdx, px, py, scale)) {
      drewParts++;
    }
  }
  return drewParts > 0;
}

export const GameCanvas: React.FC<GameCanvasProps> = ({
  state,
  atlas,
  maps,
  renderTick,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [viewSize, setViewSize] = useState<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  });

  useEffect(() => {
    const updateSize = () => {
      if (containerRef.current) {
        setViewSize({
          w: Math.max(320, containerRef.current.clientWidth),
          h: Math.max(240, containerRef.current.clientHeight),
        });
      } else {
        setViewSize({ w: window.innerWidth, h: window.innerHeight });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    if (containerRef.current) ro.observe(containerRef.current);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = viewSize.w;
    const H = viewSize.h;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const map: MapData | undefined = maps[state.currentMapId];
    if (!map) return;

    // Disable bilinear blur so Scale2x HD sprites & weapons render crisp with zero alpha halos
    ctx.imageSmoothingEnabled = false;

    ctx.fillStyle = '#070A0F';
    ctx.fillRect(0, 0, W, H);

    const mapPxW = map.w * TILE_PX;
    const mapPxH = map.h * TILE_PX;
    const heroPxX = state.hero.x * TILE_PX + TILE_PX / 2;
    const heroPxY = state.hero.y * TILE_PX + TILE_PX / 2;

    let camX = heroPxX - W / 2;
    let camY = heroPxY - H / 2;
    if (mapPxW <= W) camX = -(W - mapPxW) / 2;
    else camX = Math.max(0, Math.min(mapPxW - W, camX));

    if (mapPxH <= H) camY = -(H - mapPxH) / 2;
    else camY = Math.max(0, Math.min(mapPxH - H, camY));

    const startCol = Math.max(0, Math.floor(camX / TILE_PX) - 1);
    const endCol = Math.min(map.w - 1, Math.ceil((camX + W) / TILE_PX) + 1);
    const startRow = Math.max(0, Math.floor(camY / TILE_PX) - 1);
    const endRow = Math.min(map.h - 1, Math.ceil((camY + H) / TILE_PX) + 1);

    const exploredSet = new Set(state.exploredCells[map.id] || []);
    const detailPattern = getGroundDetailPattern(ctx);

    // 1. Render Wide-FOV HD Terrain Tiles (32px = 1:1 Scale2x)
    for (let ty = startRow; ty <= endRow; ty++) {
      for (let tx = startCol; tx <= endCol; tx++) {
        const screenX = Math.round(tx * TILE_PX - camX);
        const screenY = Math.round(ty * TILE_PX - camY);
        const tileId = map.tiles[ty]?.[tx] ?? -1;
        const walkable = map.walk[ty]?.[tx] === 1;

        let drew = false;
        if (tileId >= 0) {
          drew = drawHdAtlasSprite(ctx, atlas, tileId, screenX, screenY, TILE_SCALE);
        }
        if (!drew) {
          ctx.fillStyle = walkable ? '#1C2632' : '#0F151D';
          ctx.fillRect(screenX, screenY, TILE_PX, TILE_PX);
        }

        if (detailPattern && walkable) {
          ctx.fillStyle = detailPattern;
          ctx.fillRect(screenX, screenY, TILE_PX, TILE_PX);
        }

        if (!walkable) {
          ctx.fillStyle = 'rgba(4, 7, 12, 0.34)';
          ctx.fillRect(screenX, screenY, TILE_PX, TILE_PX);
        }

        if (walkable && !exploredSet.has(`${tx},${ty}`)) {
          ctx.fillStyle = 'rgba(6, 9, 15, 0.42)';
          ctx.fillRect(screenX, screenY, TILE_PX, TILE_PX);
        }
      }
    }

    const timeSec = state.elapsedSec;

    // 2. Portals
    for (const portal of state.portals) {
      const px = Math.round(portal.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(portal.y * TILE_PX - camY + TILE_PX / 2);
      const pulse = 0.88 + Math.sin(timeSec * 3.2) * 0.12;

      const grad = ctx.createRadialGradient(px, py, 2, px, py, 20 * pulse);
      grad.addColorStop(0, portal.isWaypoint ? 'rgba(125, 211, 252, 0.7)' : 'rgba(251, 191, 36, 0.7)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(px, py, 20 * pulse, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = portal.isWaypoint ? '#38BDF8' : '#F59E0B';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(px, py, 11 * pulse, 0, Math.PI * 2);
      ctx.stroke();

      if (Math.hypot(portal.x - state.hero.x, portal.y - state.hero.y) < 9.0) {
        ctx.font = '600 11px "Plus Jakarta Sans", sans-serif';
        const label = portal.dstMapName;
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(9, 13, 20, 0.8)';
        ctx.fillRect(px - tw / 2 - 5, py - 27, tw + 10, 15);
        ctx.fillStyle = portal.isWaypoint ? '#7DD3FC' : '#FCD34D';
        ctx.textAlign = 'center';
        ctx.fillText(label, px, py - 16);
      }
    }

    // 3. Resources (Herbs, Relics, Rune Shrines)
    for (const res of state.resources) {
      if (res.collected) continue;
      const rx = Math.round(res.x * TILE_PX - camX + TILE_PX / 2);
      const ry = Math.round(res.y * TILE_PX - camY + TILE_PX / 2);
      const bob = Math.sin(timeSec * 2.5 + res.x) * 1.5;

      if (res.kind === 'HERB') {
        ctx.fillStyle = 'rgba(16, 185, 129, 0.24)';
        ctx.beginPath();
        ctx.arc(rx, ry, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#10B981';
        ctx.beginPath();
        ctx.arc(rx - 3.5, ry + bob, 4, 0, Math.PI * 2);
        ctx.arc(rx + 3.5, ry + bob, 4, 0, Math.PI * 2);
        ctx.arc(rx, ry - 4 + bob, 4, 0, Math.PI * 2);
        ctx.fill();
      } else if (res.kind === 'RUNE_SHRINE') {
        ctx.fillStyle = 'rgba(192, 132, 252, 0.25)';
        ctx.beginPath();
        ctx.arc(rx, ry, 13, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#475569';
        ctx.fillRect(rx - 5, ry - 10, 10, 15);
        ctx.fillStyle = '#C084FC';
        ctx.fillRect(rx - 2, ry - 6, 4, 6);
      } else {
        ctx.fillStyle = 'rgba(251, 191, 36, 0.26)';
        ctx.beginPath();
        ctx.arc(rx, ry, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#FBBF24';
        ctx.beginPath();
        ctx.moveTo(rx, ry - 7 + bob);
        ctx.lineTo(rx + 6, ry + bob);
        ctx.lineTo(rx, ry + 7 + bob);
        ctx.lineTo(rx - 6, ry + bob);
        ctx.closePath();
        ctx.fill();
      }

      if (Math.hypot(res.x - state.hero.x, res.y - state.hero.y) < 7.0) {
        ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(9, 13, 20, 0.78)';
        const lw = ctx.measureText(res.label).width;
        ctx.fillRect(rx - lw / 2 - 4, ry - 22, lw + 8, 14);
        ctx.fillStyle = res.kind === 'HERB' ? '#6EE7B7' : res.kind === 'RUNE_SHRINE' ? '#E9D5FF' : '#FDE68A';
        ctx.fillText(res.label, rx, ry - 12);
      }
    }

    // 4. Drops & Chests
    for (const drop of state.drops) {
      const px = Math.round(drop.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(drop.y * TILE_PX - camY + TILE_PX / 2);
      if (drop.isChest) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.2)';
        ctx.beginPath();
        ctx.arc(px, py, 14, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#78350F';
        ctx.fillRect(px - 9, py - 7, 18, 14);
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(px - 9, py - 7, 18, 14);
        ctx.fillStyle = '#FBBF24';
        ctx.fillRect(px - 2, py - 1, 4, 3);
      } else {
        const bob = Math.sin(timeSec * 4 + drop.x) * 2;
        ctx.beginPath();
        ctx.arc(px, py + bob, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#F59E0B';
        ctx.fill();
        ctx.strokeStyle = '#FEF3C7';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }

    // 5. NPCs
    for (const npc of state.npcs) {
      const px = Math.round(npc.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(npc.y * TILE_PX - camY + TILE_PX / 2);

      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      ctx.beginPath();
      ctx.ellipse(px, py + 11, 10, 4, 0, 0, Math.PI * 2);
      ctx.fill();

      const drewSprite = drawCompositeActor(ctx, atlas, npc.actorId, 0, Math.floor(timeSec * 2), px, py, ACTOR_SCALE);
      if (!drewSprite) {
        ctx.fillStyle = npc.role === 'MERCHANT' ? '#0EA5E9' : '#10B981';
        ctx.fillRect(px - 8, py - 12, 16, 20);
      }

      ctx.font = '700 12px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = npc.role === 'MERCHANT' ? '#38BDF8' : state.questTurnInReady ? '#FBBF24' : '#34D399';
      ctx.fillText(npc.role === 'MERCHANT' ? '₽' : state.questTurnInReady ? '?' : '!', px, py - 26);

      ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
      const nw = ctx.measureText(npc.name).width;
      ctx.fillStyle = 'rgba(9, 13, 20, 0.8)';
      ctx.fillRect(px - nw / 2 - 4, py + 14, nw + 8, 13);
      ctx.fillStyle = '#E2E8F0';
      ctx.fillText(npc.name, px, py + 24);
    }

    // 6. Enemies
    for (const enemy of state.enemies) {
      const px = Math.round(enemy.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(enemy.y * TILE_PX - camY + TILE_PX / 2);

      ctx.fillStyle = enemy.isBoss ? 'rgba(220, 38, 38, 0.35)' : 'rgba(0, 0, 0, 0.42)';
      ctx.beginPath();
      ctx.ellipse(px, py + 11, enemy.isBoss ? 15 : 10, 4, 0, 0, Math.PI * 2);
      ctx.fill();

      const actorScale = enemy.isBoss ? ACTOR_SCALE * 1.25 : ACTOR_SCALE;
      const actorStates = atlas.actors[enemy.actorId];
      // Monster atlas direction order is UP, DOWN, LEFT, RIGHT.
      // Game Direction order is UP, LEFT, DOWN, RIGHT.
      const mobDirOffset: Record<Direction, number> = {
        0: 0, // UP
        1: 2, // LEFT
        2: 1, // DOWN
        3: 3, // RIGHT
      };
      const mobDir = mobDirOffset[enemy.dir];
      // The 12-state layout is the only layout with verified idle/attack/walk groups.
      // Actors with fewer states safely use their own directional idle set.
      const hasActionStates = !!actorStates && actorStates.length >= 12;
      const attackAnimTimer = enemy.attackAnimTimer ?? 0;
      const mobStateIdx = hasActionStates
        ? enemy.stunTimer > 0
          ? mobDir
          : attackAnimTimer > 0
          ? 4 + mobDir
          : enemy.isMoving
          ? 8 + mobDir
          : mobDir
        : mobDir;
      const attackDuration = enemy.isBoss ? 0.5 : 0.42;
      const attackFrameCount = actorStates?.[4 + mobDir]?.length ?? 1;
      const attackElapsed = Math.max(0, attackDuration - attackAnimTimer);
      const mobFrameTick = attackAnimTimer > 0
        ? (attackElapsed / attackDuration) * attackFrameCount
        : enemy.animPhase;
      const drewMob = drawCompositeActor(
        ctx,
        atlas,
        enemy.actorId,
        mobStateIdx,
        mobFrameTick,
        px,
        py,
        actorScale
      );

      if (!drewMob) {
        ctx.fillStyle = enemy.isBoss ? '#DC2626' : '#991B1B';
        ctx.beginPath();
        ctx.arc(px, py - 2, enemy.isBoss ? 12 : 9, 0, Math.PI * 2);
        ctx.fill();
      }

      if (enemy.stunTimer > 0) {
        ctx.font = '700 10px "Plus Jakarta Sans", sans-serif';
        ctx.fillStyle = '#FBBF24';
        ctx.textAlign = 'center';
        ctx.fillText('ОГЛУШЁН', px, py - 28);
      } else if (enemy.slowTimer > 0) {
        ctx.font = '600 9px "Plus Jakarta Sans", sans-serif';
        ctx.fillStyle = '#7DD3FC';
        ctx.textAlign = 'center';
        ctx.fillText('ЗАМЕДЛЕН', px, py - 27);
      }

      if (enemy.hp < enemy.maxHp || enemy.isBoss || enemy.aggro) {
        const bw = enemy.isBoss ? 44 : 28;
        const bx = px - bw / 2;
        const by = py - 23;
        ctx.fillStyle = 'rgba(9, 13, 20, 0.85)';
        ctx.fillRect(bx - 1, by - 1, bw + 2, 5);
        const ratio = Math.max(0, enemy.hp / Math.max(1, enemy.maxHp));
        ctx.fillStyle = enemy.isBoss ? '#F59E0B' : '#EF4444';
        ctx.fillRect(bx, by, Math.round(bw * ratio), 3);

        if (enemy.isBoss || enemy.aggro) {
          ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
          ctx.fillStyle = enemy.isBoss ? '#FCD34D' : '#F1F5F9';
          ctx.textAlign = 'center';
          ctx.fillText(enemy.name, px, by - 4);
        }
      }
    }

    // 7. Hero Бурхан (verified actor 34 state table):
    // 0..3 = IDLE (2f), 4..7 = WALK/RUN (4f), 8..11 = GUARD (2f),
    // 12..15 = SWORD SLASH ATTACK (7f), 16..19 = JUMP SLAM (13f), 20..23 = CAST/THRUST (10-12f)
    {
      const { hero } = state;
      const hx = Math.round(hero.x * TILE_PX - camX + TILE_PX / 2);
      const hy = Math.round(hero.y * TILE_PX - camY + TILE_PX / 2);

      const glow = ctx.createRadialGradient(hx, hy, 4, hx, hy, 64);
      glow.addColorStop(0, 'rgba(251, 191, 36, 0.14)');
      glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(hx, hy, 64, 0, Math.PI * 2);
      ctx.fill();

      if (hero.lightningShieldOn) {
        ctx.save();
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.78)';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        ctx.arc(hx, hy - 3, 20, timeSec * 2.4, timeSec * 2.4 + Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if (hero.titanPowerTimer > 0) {
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(hx, hy - 3, 17, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
      ctx.beginPath();
      ctx.ellipse(hx, hy + 11, 11, 4.5, 0, 0, Math.PI * 2);
      ctx.fill();

      const dirOff = HERO_DIR_OFFSET[hero.dir];
      let actorStateIdx = dirOff; // 0..3 IDLE
      let frameTick = timeSec * 2.2;
      if (hero.animState === 'ATTACK') {
        actorStateIdx = 12 + dirOff;
        frameTick = Math.min(6, Math.max(0, Math.floor(((0.34 - hero.animTimer) / 0.34) * 7)));
      } else if (hero.animState === 'CAST') {
        actorStateIdx = 20 + dirOff;
        frameTick = Math.min(9, Math.max(0, Math.floor(((0.42 - hero.animTimer) / 0.42) * 10)));
      } else if (hero.animState === 'WALK') {
        actorStateIdx = 4 + dirOff;
        frameTick = timeSec * 9.5;
      }

      const drewHero = drawCompositeActor(
        ctx,
        atlas,
        34,
        actorStateIdx,
        frameTick,
        hx,
        hy,
        ACTOR_SCALE,
        hero.titanPowerTimer > 0 || hero.lightningShieldOn
      );

      if (!drewHero) {
        ctx.fillStyle = '#F59E0B';
        ctx.fillRect(hx - 8, hy - 12, 16, 20);
      }

      if (hero.hurtTimer > 0) {
        ctx.fillStyle = 'rgba(239, 68, 68, 0.35)';
        ctx.beginPath();
        ctx.arc(hx, hy - 3, 13, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 8. Spell & Slash Effects
    for (const fx of state.effects) {
      const fxX = Math.round(fx.x * TILE_PX - camX + TILE_PX / 2);
      const fxY = Math.round(fx.y * TILE_PX - camY + TILE_PX / 2);
      const progress = 1 - fx.ttl / Math.max(0.01, fx.maxTtl);
      const alpha = Math.max(0, 1 - progress);
      const radPx = fx.radius * TILE_PX * (0.45 + 0.55 * progress);

      ctx.save();
      ctx.globalAlpha = alpha;
      if (fx.kind === 'SLASH') {
        ctx.strokeStyle = '#FDE68A';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(fxX, fxY, 13 + progress * 7, -0.7, 1.3);
        ctx.stroke();
      } else if (fx.kind === 'FIRE_NOVA') {
        ctx.fillStyle = 'rgba(249, 115, 22, 0.25)';
        ctx.strokeStyle = '#FB923C';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (fx.kind === 'AVALANCHE') {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.24)';
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (fx.kind === 'BLIZZARD' || fx.kind === 'ICE_LANCE') {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
        ctx.strokeStyle = '#38BDF8';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (fx.kind === 'LIGHTNING') {
        ctx.strokeStyle = '#7DD3FC';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radPx, 0, Math.PI * 2);
        ctx.stroke();
      } else if (fx.kind === 'HEAL') {
        ctx.strokeStyle = '#34D399';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(fxX, fxY, 11 + progress * 12, 0, Math.PI * 2);
        ctx.stroke();
      } else if (fx.kind === 'LEVEL_UP') {
        ctx.strokeStyle = '#FBBF24';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(fxX, fxY, 14 + progress * 24, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 9. Floating Numbers
    for (const ft of state.floatingTexts) {
      const tx = Math.round(ft.x * TILE_PX - camX + TILE_PX / 2);
      const ty = Math.round(ft.y * TILE_PX - camY + TILE_PX / 2);
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, ft.ttl / Math.max(0.1, ft.maxTtl * 0.7)));
      ctx.font = '700 12px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#070A0F';
      ctx.fillText(ft.text, tx + 1, ty + 1);
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, tx, ty);
      ctx.restore();
    }

    // 10. Compact Top-Right Minimap (96px max)
    {
      const mmMax = 96;
      const cell = Math.max(1.8, Math.min(3, mmMax / Math.max(map.w, map.h)));
      const mmW = Math.round(map.w * cell);
      const mmH = Math.round(map.h * cell);
      const mmX = W - mmW - 12;
      const mmY = 12;

      ctx.fillStyle = 'rgba(10, 14, 21, 0.85)';
      ctx.fillRect(mmX - 3, mmY - 3, mmW + 6, mmH + 6);
      ctx.strokeStyle = 'rgba(180, 142, 74, 0.4)';
      ctx.lineWidth = 1;
      ctx.strokeRect(mmX - 3, mmY - 3, mmW + 6, mmH + 6);

      for (let y = 0; y < map.h; y++) {
        for (let x = 0; x < map.w; x++) {
          if (map.walk[y]?.[x] === 1) {
            ctx.fillStyle = exploredSet.has(`${x},${y}`) ? '#334155' : '#182230';
            ctx.fillRect(mmX + x * cell, mmY + y * cell, cell, cell);
          }
        }
      }
      for (const r of state.resources) {
        if (!r.collected) {
          ctx.fillStyle = r.kind === 'HERB' ? '#10B981' : '#C084FC';
          ctx.fillRect(mmX + r.x * cell - 1, mmY + r.y * cell - 1, 2.5, 2.5);
        }
      }
      for (const p of state.portals) {
        ctx.fillStyle = p.isWaypoint ? '#38BDF8' : '#F59E0B';
        ctx.fillRect(mmX + p.x * cell - 1, mmY + p.y * cell - 1, 3, 3);
      }
      for (const e of state.enemies) {
        ctx.fillStyle = e.isBoss ? '#FBBF24' : '#EF4444';
        ctx.fillRect(mmX + e.x * cell - 1, mmY + e.y * cell - 1, e.isBoss ? 3.5 : 2, e.isBoss ? 3.5 : 2);
      }
      ctx.fillStyle = '#34D399';
      ctx.fillRect(mmX + state.hero.x * cell - 1.5, mmY + state.hero.y * cell - 1.5, 3.5, 3.5);
    }
  }, [state, atlas, maps, renderTick, viewSize]);

  return (
    <div ref={containerRef} className="w-full h-full relative">
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
};
