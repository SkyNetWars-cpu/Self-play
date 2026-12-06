import React, { useEffect, useRef, useState } from 'react';
import { getGroundDetailPattern, getHdSpriteCanvas, HD_SCALE } from '../engine/hdTextures';
import { drawEffect, drawShieldOrbit, drawTitanAura, drawZone } from '../engine/effectsRenderer';
import { ENEMY_DEATH_ANIM_SEC } from '../engine/rpgEngine';
import { AtlasData, Direction, EnemyEntity, MapData, SimulationState } from '../types/game';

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

/**
 * Раскладка состояний спрайтов мобов (проверена по atlas.json и отрисовкой кадров):
 * по 4 состояния на группу, внутри группы +0=вниз, +1=вправо, +2=вверх, +3=влево:
 * 0 — покой, 4 — ходьба, 8 — получение удара, 12 — смерть, 16 — атака (у некоторых мобов есть 20 — вторая атака).
 * Мобы боковые, поэтому берём только «вправо»/«влево» по faceRight.
 */
const MOB_GROUP = { IDLE: 0, WALK: 4, HIT: 8, DEATH: 12, ATTACK: 16 } as const;
const ENEMY_ATTACK_ANIM_SEC = 0.55;

function pickMobAnimation(
  atlas: AtlasData,
  enemy: EnemyEntity,
  timeSec: number
): { stateIdx: number; frame: number; alpha: number } {
  const side = enemy.faceRight ? 1 : 3;
  const states = atlas.actors[enemy.actorId] || [];
  const framesOf = (idx: number): number => (states[idx] ? states[idx].length : 0);
  const progressFrame = (idx: number, progress: number): number => {
    const n = Math.max(1, framesOf(idx));
    return Math.min(n - 1, Math.max(0, Math.floor(progress * n)));
  };

  if (enemy.deathTimer > 0 || enemy.hp <= 0) {
    const idx = MOB_GROUP.DEATH + side;
    const prog = 1 - Math.max(0, enemy.deathTimer) / ENEMY_DEATH_ANIM_SEC;
    return { stateIdx: framesOf(idx) > 0 ? idx : side, frame: progressFrame(idx, prog), alpha: prog > 0.8 ? 1 - (prog - 0.8) * 5 : 1 };
  }
  if (enemy.attackAnim > 0 && framesOf(MOB_GROUP.ATTACK + side) > 0) {
    const idx = MOB_GROUP.ATTACK + side;
    return { stateIdx: idx, frame: progressFrame(idx, 1 - enemy.attackAnim / ENEMY_ATTACK_ANIM_SEC), alpha: 1 };
  }
  if ((enemy.stunTimer > 0 || enemy.hurtTimer > 0.05) && framesOf(MOB_GROUP.HIT + side) > 0) {
    const idx = MOB_GROUP.HIT + side;
    const prog = enemy.stunTimer > 0 ? 0.2 + 0.3 * Math.abs(Math.sin(timeSec * 9)) : 1 - enemy.hurtTimer / 0.18;
    return { stateIdx: idx, frame: progressFrame(idx, prog), alpha: 1 };
  }
  if (enemy.animState === 'WALK' && framesOf(MOB_GROUP.WALK + side) > 0) {
    const idx = MOB_GROUP.WALK + side;
    return { stateIdx: idx, frame: Math.floor(enemy.walkPhase) % Math.max(1, framesOf(idx)), alpha: 1 };
  }
  const idx = MOB_GROUP.IDLE + side;
  return { stateIdx: idx, frame: Math.floor(enemy.animPhase * 0.55) % Math.max(1, framesOf(idx)), alpha: 1 };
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

    // 4b. Зоны урона («Ледяное поле»)
    for (const zone of state.zones) {
      drawZone(
        ctx,
        zone,
        Math.round(zone.x * TILE_PX - camX + TILE_PX / 2),
        Math.round(zone.y * TILE_PX - camY + TILE_PX / 2),
        TILE_PX,
        timeSec
      );
    }

    // 5. NPCs
    for (const npc of state.npcs) {
      const px = Math.round(npc.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(npc.y * TILE_PX - camY + TILE_PX / 2);

      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      ctx.beginPath();
      ctx.ellipse(px, py + 11, 10, 4, 0, 0, Math.PI * 2);
      ctx.fill();

      // NPC оживает: поворачивается к герою, когда тот рядом, и слегка «дышит».
      const nDx = state.hero.x - npc.x;
      const nDy = state.hero.y - npc.y;
      const nearHero = Math.hypot(nDx, nDy) < 6;
      const npcStates = atlas.actors[npc.actorId]?.length ?? 0;
      let npcDir: Direction = 2;
      if (nearHero) {
        npcDir = Math.abs(nDx) > Math.abs(nDy) * 1.3 ? (nDx > 0 ? 3 : 1) : nDy > 0 ? 2 : 0;
      }
      const npcStateIdx = npcStates >= 4 ? HERO_DIR_OFFSET[npcDir] : 0;
      const breathe = Math.sin(timeSec * 2.2 + npc.x) * 0.9;
      const drewSprite = drawCompositeActor(
        ctx,
        atlas,
        npc.actorId,
        npcStateIdx,
        Math.floor(timeSec * 1.7 + npc.x),
        px,
        py + breathe,
        ACTOR_SCALE
      );
      if (!drewSprite) {
        ctx.fillStyle = npc.role === 'MERCHANT' ? '#0EA5E9' : '#10B981';
        ctx.fillRect(px - 8, py - 12, 16, 20);
      }

      // Маркер над головой подпрыгивает.
      const markY = py - 26 + Math.sin(timeSec * 4 + npc.y) * 2;
      ctx.font = '700 12px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = npc.role === 'MERCHANT' ? '#38BDF8' : state.questTurnInReady ? '#FBBF24' : '#34D399';
      ctx.fillText(npc.role === 'MERCHANT' ? '₽' : state.questTurnInReady ? '?' : '!', px, markY);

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
      const anim = pickMobAnimation(atlas, enemy, timeSec);
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, anim.alpha));
      const drewMob = drawCompositeActor(
        ctx,
        atlas,
        enemy.actorId,
        anim.stateIdx,
        anim.frame,
        px,
        py,
        actorScale
      );
      ctx.restore();

      if (!drewMob) {
        ctx.fillStyle = enemy.isBoss ? '#DC2626' : '#991B1B';
        ctx.beginPath();
        ctx.arc(px, py - 2, enemy.isBoss ? 12 : 9, 0, Math.PI * 2);
        ctx.fill();
      }

      const isDying = enemy.deathTimer > 0 || enemy.hp <= 0;
      if (isDying) continue;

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

      if (hero.titanPowerTimer > 0) drawTitanAura(ctx, hx, hy, timeSec, hero.titanPowerTimer);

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
        // Кадр ходьбы привязан к пройденному пути: ноги не «скользят» и не топчутся на месте.
        frameTick = hero.walkPhase * 3.4;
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

      if (hero.lightningShieldOn) drawShieldOrbit(ctx, hx, hy, timeSec);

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
      drawEffect(ctx, fx, fxX, fxY, TILE_PX, timeSec);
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
