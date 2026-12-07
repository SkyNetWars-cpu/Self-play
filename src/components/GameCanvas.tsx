import React, { useEffect, useRef, useState } from 'react';
import { getGroundDetailPattern, getHdSpriteCanvas, HD_SCALE, subscribeTextureReady } from '../engine/hdTextures';
import { getMapPlacedProps } from '../engine/mapProps';
import { AtlasData, Direction, MapData, SimulationState } from '../types/game';

interface GameCanvasProps {
  state: SimulationState;
  atlas: AtlasData;
  maps: MapData[];
  renderTick: number;
}

// Wide tactical RPG camera (~2.1x larger visible map area than 32px tiles)
const TILE_PX = 22;
const TILE_SCALE = TILE_PX / 16; // 1.375x
const ACTOR_SCALE = 1.25;
const ZOOM_RATIO = TILE_PX / 32;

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
  const [, , , tr] = sp;
  const hdSprite = getHdSpriteCanvas(atlas, spriteIdx);
  if (!hdSprite) return false;

  const sw = hdSprite.width;
  const sh = hdSprite.height;
  const dw = Math.round((sw / HD_SCALE) * scale);
  const dh = Math.round((sh / HD_SCALE) * scale);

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

function drawCompositeFrame(
  ctx: CanvasRenderingContext2D,
  atlas: AtlasData,
  compId: number,
  actorId: number,
  centerX: number,
  centerY: number,
  scale: number,
  showBuffSparkles: boolean
): boolean {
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
    if (drawHdAtlasSprite(ctx, atlas, spIdx, px, py, scale)) drewParts++;
  }
  return drewParts > 0;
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
  showBuffSparkles = false,
  interpolateFrames = false
): boolean {
  const actorStates = atlas.actors[actorId];
  if (!actorStates || actorStates.length === 0) return false;
  const safeState = actorStates[stateIdx % actorStates.length] || actorStates[0];
  if (!safeState || safeState.length === 0) return false;

  if (!interpolateFrames || safeState.length < 2 || !Number.isFinite(frameTick)) {
    const frameIndex = ((Math.floor(frameTick) % safeState.length) + safeState.length) % safeState.length;
    return drawCompositeFrame(ctx, atlas, safeState[frameIndex], actorId, centerX, centerY, scale, showBuffSparkles);
  }

  // Blend adjacent atlas poses at the same anchor point. This softens the hard
  // frame cuts without changing gameplay timing or the original sprite artwork.
  const framePosition = ((frameTick % safeState.length) + safeState.length) % safeState.length;
  const currentIndex = Math.floor(framePosition);
  const nextIndex = (currentIndex + 1) % safeState.length;
  const rawBlend = framePosition - currentIndex;
  const blend = rawBlend * rawBlend * (3 - 2 * rawBlend);
  const currentAlpha = ctx.globalAlpha;

  ctx.save();
  ctx.globalAlpha = currentAlpha * (1 - blend);
  const drewCurrent = drawCompositeFrame(
    ctx, atlas, safeState[currentIndex], actorId, centerX, centerY, scale, showBuffSparkles
  );
  ctx.globalAlpha = currentAlpha * blend;
  const drewNext = drawCompositeFrame(
    ctx, atlas, safeState[nextIndex], actorId, centerX, centerY, scale, showBuffSparkles
  );
  ctx.restore();
  return drewCurrent || drewNext;
}

export const GameCanvas: React.FC<GameCanvasProps> = ({
  state,
  atlas,
  maps,
  renderTick,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [textureTick, setTextureTick] = useState(0);
  const [viewSize, setViewSize] = useState<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  });

  useEffect(() => {
    return subscribeTextureReady(() => setTextureTick((t) => t + 1));
  }, []);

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
        let tileId = map.tiles[ty]?.[tx] ?? -1;
        const walkable = map.walk[ty]?.[tx] === 1;

        if (tileId < 0) {
          const neighbors = [
            map.tiles[ty]?.[tx - 1] ?? -1,
            map.tiles[ty]?.[tx + 1] ?? -1,
            map.tiles[ty - 1]?.[tx] ?? -1,
            map.tiles[ty + 1]?.[tx] ?? -1,
          ].filter((id) => id >= 0);
          if (neighbors.length >= 3) {
            tileId = neighbors[0];
          }
        }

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

    // 2. Portals (with authentic rune stone pad & hovering portal diamond when defined in map.actors)
    const mapActorsSet = new Set(map.actors || []);
    const hasPortalPad = mapActorsSet.has(7);
    const hasPortalCrystal = mapActorsSet.has(31);
    const hasPortalSpark = mapActorsSet.has(33);
    for (const portal of state.portals) {
      const px = Math.round(portal.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(portal.y * TILE_PX - camY + TILE_PX / 2);
      const pulse = 0.88 + Math.sin(timeSec * 3.2) * 0.12;

      if (hasPortalPad) {
        drawCompositeActor(ctx, atlas, 7, 0, 0, px, py + 1, 1.25 * ZOOM_RATIO);
      }

      const grad = ctx.createRadialGradient(px, py, 2, px, py, 16 * pulse);
      grad.addColorStop(0, portal.isWaypoint ? 'rgba(125, 211, 252, 0.7)' : 'rgba(251, 191, 36, 0.7)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(px, py, 16 * pulse, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = portal.isWaypoint ? '#38BDF8' : '#F59E0B';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(px, py, 9 * pulse, 0, Math.PI * 2);
      ctx.stroke();

      if (hasPortalCrystal) {
        const hoverY = py - 7 + Math.sin(timeSec * 2.6 + portal.x) * 2;
        drawCompositeActor(ctx, atlas, 31, 0, timeSec * 5, px, hoverY, 1.25 * ZOOM_RATIO);
      }
      if (hasPortalSpark) {
        const sx = px + Math.cos(timeSec * 2.4 + portal.y) * 9;
        const sy = py - 6 + Math.sin(timeSec * 3.1 + portal.x) * 3;
        drawCompositeActor(ctx, atlas, 33, 0, timeSec * 7, sx, sy, 1.25 * ZOOM_RATIO);
      }

      if (Math.hypot(portal.x - state.hero.x, portal.y - state.hero.y) < 11.0) {
        ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
        const label = portal.dstMapName;
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(9, 13, 20, 0.82)';
        ctx.fillRect(px - tw / 2 - 4, py - 22, tw + 8, 13);
        ctx.fillStyle = portal.isWaypoint ? '#7DD3FC' : '#FCD34D';
        ctx.textAlign = 'center';
        ctx.fillText(label, px, py - 12);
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
        ctx.arc(rx, ry, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#10B981';
        ctx.beginPath();
        ctx.arc(rx - 2.5, ry + bob, 3, 0, Math.PI * 2);
        ctx.arc(rx + 2.5, ry + bob, 3, 0, Math.PI * 2);
        ctx.arc(rx, ry - 3 + bob, 3, 0, Math.PI * 2);
        ctx.fill();
      } else if (res.kind === 'RUNE_SHRINE') {
        ctx.fillStyle = 'rgba(192, 132, 252, 0.25)';
        ctx.beginPath();
        ctx.arc(rx, ry, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#475569';
        ctx.fillRect(rx - 4, ry - 7, 8, 11);
        ctx.fillStyle = '#C084FC';
        ctx.fillRect(rx - 1.5, ry - 4.5, 3, 4.5);
      } else {
        ctx.fillStyle = 'rgba(251, 191, 36, 0.26)';
        ctx.beginPath();
        ctx.arc(rx, ry, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#FBBF24';
        ctx.beginPath();
        ctx.moveTo(rx, ry - 5 + bob);
        ctx.lineTo(rx + 4.5, ry + bob);
        ctx.lineTo(rx, ry + 5 + bob);
        ctx.lineTo(rx - 4.5, ry + bob);
        ctx.closePath();
        ctx.fill();
      }

      if (Math.hypot(res.x - state.hero.x, res.y - state.hero.y) < 8.0) {
        ctx.font = '600 9px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(9, 13, 20, 0.78)';
        const lw = ctx.measureText(res.label).width;
        ctx.fillRect(rx - lw / 2 - 3, ry - 18, lw + 6, 12);
        ctx.fillStyle = res.kind === 'HERB' ? '#6EE7B7' : res.kind === 'RUNE_SHRINE' ? '#E9D5FF' : '#FDE68A';
        ctx.fillText(res.label, rx, ry - 9);
      }
    }

    // 4. Drops & Chests
    for (const drop of state.drops) {
      const px = Math.round(drop.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(drop.y * TILE_PX - camY + TILE_PX / 2);
      if (drop.isChest) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.2)';
        ctx.beginPath();
        ctx.arc(px, py, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#78350F';
        ctx.fillRect(px - 6.5, py - 5, 13, 10);
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(px - 6.5, py - 5, 13, 10);
        ctx.fillStyle = '#FBBF24';
        ctx.fillRect(px - 1.5, py - 1, 3, 2);
      } else {
        const bob = Math.sin(timeSec * 4 + drop.x) * 1.5;
        ctx.beginPath();
        ctx.arc(px, py + bob, 3.8, 0, Math.PI * 2);
        ctx.fillStyle = '#F59E0B';
        ctx.fill();
        ctx.strokeStyle = '#FEF3C7';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    // 5-8. Depth-sorted Environmental Props, NPCs, Enemies, Companion & Hero
    const depthDrawables: { sortY: number; draw: () => void }[] = [];
    const labelOverlays: (() => void)[] = [];

    // 5a. Environmental Map Props (trees, houses, rocks, tents, dragon bones, banners, signposts, braziers)
    const mapProps = getMapPlacedProps(map, atlas);
    for (const prop of mapProps) {
      if (
        prop.x < startCol - 4 ||
        prop.x > endCol + 4 ||
        prop.y < startRow - 4 ||
        prop.y > endRow + 4
      ) {
        continue;
      }
      const px = Math.round(prop.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(prop.y * TILE_PX - camY + TILE_PX / 2);
      const isRevealed =
        exploredSet.has(`${prop.x},${prop.y}`) ||
        exploredSet.has(`${prop.x},${prop.y + 1}`) ||
        exploredSet.has(`${prop.x},${prop.y - 1}`) ||
        exploredSet.has(`${prop.x + 1},${prop.y}`) ||
        exploredSet.has(`${prop.x - 1},${prop.y}`) ||
        Math.hypot(prop.x - state.hero.x, prop.y - state.hero.y) <= 7.5;

      depthDrawables.push({
        sortY: py + Math.round(prop.sortOffsetY * ZOOM_RATIO),
        draw: () => {
          ctx.save();
          if (!isRevealed) ctx.globalAlpha = 0.62;
          if (prop.actorId === 26) {
            const flicker = 0.88 + Math.sin(timeSec * 9 + prop.x) * 0.12;
            const fireGlow = ctx.createRadialGradient(px, py - 7, 2, px, py - 7, 22 * flicker);
            fireGlow.addColorStop(0, 'rgba(251, 146, 60, 0.36)');
            fireGlow.addColorStop(1, 'rgba(234, 88, 12, 0)');
            ctx.fillStyle = fireGlow;
            ctx.beginPath();
            ctx.arc(px, py - 7, 22 * flicker, 0, Math.PI * 2);
            ctx.fill();
          }
          drawCompositeActor(
            ctx,
            atlas,
            prop.actorId,
            0,
            prop.animated ? timeSec * 6 + prop.x : 0,
            px,
            py,
            prop.scale * ZOOM_RATIO
          );
          ctx.restore();
        },
      });
    }

    // 5b. NPCs
    for (const npc of state.npcs) {
      const px = Math.round(npc.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(npc.y * TILE_PX - camY + TILE_PX / 2);
      depthDrawables.push({
        sortY: py + 7,
        draw: () => {
          ctx.fillStyle = 'rgba(0,0,0,0.45)';
          ctx.beginPath();
          ctx.ellipse(px, py + 8, 7.5, 3, 0, 0, Math.PI * 2);
          ctx.fill();

          const drewSprite = drawCompositeActor(ctx, atlas, npc.actorId, 0, Math.floor(timeSec * 2), px, py, ACTOR_SCALE);
          if (!drewSprite) {
            ctx.fillStyle = npc.role === 'MERCHANT' ? '#0EA5E9' : '#10B981';
            ctx.fillRect(px - 6, py - 9, 12, 15);
          }
        },
      });
      labelOverlays.push(() => {
        ctx.font = '700 11px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = npc.role === 'MERCHANT' ? '#38BDF8' : state.questTurnInReady ? '#FBBF24' : '#34D399';
        ctx.fillText(npc.role === 'MERCHANT' ? '₽' : state.questTurnInReady ? '?' : '!', px, py - 19);

        ctx.font = '600 9px "Plus Jakarta Sans", sans-serif';
        const nw = ctx.measureText(npc.name).width;
        ctx.fillStyle = 'rgba(9, 13, 20, 0.8)';
        ctx.fillRect(px - nw / 2 - 3, py + 10, nw + 6, 12);
        ctx.fillStyle = '#E2E8F0';
        ctx.fillText(npc.name, px, py + 19);
      });
    }

    // 6. Enemies
    for (const enemy of state.enemies) {
      const px = Math.round(enemy.x * TILE_PX - camX + TILE_PX / 2);
      const py = Math.round(enemy.y * TILE_PX - camY + TILE_PX / 2);
      depthDrawables.push({
        sortY: py + 7,
        draw: () => {
          ctx.fillStyle = enemy.isBoss ? 'rgba(220, 38, 38, 0.35)' : 'rgba(0, 0, 0, 0.42)';
          ctx.beginPath();
          ctx.ellipse(px, py + 8, enemy.isBoss ? 11 : 7.5, 3, 0, 0, Math.PI * 2);
          ctx.fill();

          const actorScale = enemy.isBoss ? ACTOR_SCALE * 1.25 : ACTOR_SCALE;
          const actorStates = atlas.actors[enemy.actorId];
          const mobDir = HERO_DIR_OFFSET[enemy.dir];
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
        },
      });

      labelOverlays.push(() => {
        if (enemy.stunTimer > 0) {
          ctx.font = '700 9px "Plus Jakarta Sans", sans-serif';
          ctx.fillStyle = '#FBBF24';
          ctx.textAlign = 'center';
          ctx.fillText('ОГЛУШЁН', px, py - 21);
        } else if (enemy.slowTimer > 0) {
          ctx.font = '600 8px "Plus Jakarta Sans", sans-serif';
          ctx.fillStyle = '#7DD3FC';
          ctx.textAlign = 'center';
          ctx.fillText('ЗАМЕДЛЕН', px, py - 20);
        }

        if (enemy.hp < enemy.maxHp || enemy.isBoss || enemy.aggro) {
          const bw = enemy.isBoss ? 34 : 22;
          const bx = px - bw / 2;
          const by = py - 17;
          ctx.fillStyle = 'rgba(9, 13, 20, 0.85)';
          ctx.fillRect(bx - 1, by - 1, bw + 2, 4);
          const ratio = Math.max(0, enemy.hp / Math.max(1, enemy.maxHp));
          ctx.fillStyle = enemy.isBoss ? '#F59E0B' : '#EF4444';
          ctx.fillRect(bx, by, Math.round(bw * ratio), 2.5);

          if (enemy.isBoss || enemy.aggro) {
            ctx.font = '600 9px "Plus Jakarta Sans", sans-serif';
            ctx.fillStyle = enemy.isBoss ? '#FCD34D' : '#F1F5F9';
            ctx.textAlign = 'center';
            ctx.fillText(enemy.name, px, by - 3);
          }
        }
      });
    }

    // 7. Companion ally (Rendered only when on the same map as Burhan; fully animated actor 90).
    if (state.companion?.hero && state.companion.lastMapId === state.currentMapId) {
      const companionName = state.companion.name;
      const ally = state.companion.hero;
      const ax = Math.round(ally.x * TILE_PX - camX + TILE_PX / 2);
      const ay = Math.round(ally.y * TILE_PX - camY + TILE_PX / 2);

      depthDrawables.push({
        sortY: ay + 7,
        draw: () => {
          const allyGlow = ctx.createRadialGradient(ax, ay, 2, ax, ay, 38);
          allyGlow.addColorStop(0, 'rgba(56, 189, 248, 0.28)');
          allyGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = allyGlow;
          ctx.beginPath(); ctx.arc(ax, ay, 38, 0, Math.PI * 2); ctx.fill();

          ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
          ctx.beginPath(); ctx.ellipse(ax, ay + 8, 8, 3.2, 0, 0, Math.PI * 2); ctx.fill();

          const dir = HERO_DIR_OFFSET[ally.dir];
          const allyStates = atlas.actors[90];
          let allyStateIdx = dir; // 0..3 IDLE
          let allyFrameTick = timeSec * 2.2;
          let allyInterpolate = true;

          if (ally.animState === 'CAST' && ally.animTimer > 0) {
            // Actor 90: 12..15 quick magic cast (6f), 20..23 heavy/ultimate skill strike (9f)
            allyStateIdx = ally.animVariant === 'SKILL_MAGIC' ? 12 + dir : 20 + dir;
            const framesCount = allyStates?.[allyStateIdx]?.length || 1;
            const dur = Math.max(0.15, ally.animDuration || 0.64);
            const prog = Math.max(0, Math.min(0.999, (dur - ally.animTimer) / dur));
            allyFrameTick = prog * framesCount;
            allyInterpolate = false;
          } else if (ally.animState === 'ATTACK' && ally.animTimer > 0) {
            // Actor 90: 16..19 full 7-frame sword slash
            allyStateIdx = 16 + dir;
            const framesCount = allyStates?.[allyStateIdx]?.length || 1;
            const dur = Math.max(0.15, ally.animDuration || 0.42);
            const prog = Math.max(0, Math.min(0.999, (dur - ally.animTimer) / dur));
            allyFrameTick = prog * framesCount;
            allyInterpolate = false;
          } else if (ally.animState === 'HURT' || (ally.hurtTimer > 0 && ally.animTimer <= 0)) {
            // Actor 90: 8..11 hurt/guard stance
            allyStateIdx = 8 + dir;
            allyFrameTick = timeSec * 8;
            allyInterpolate = false;
          } else if (ally.animState === 'WALK') {
            allyStateIdx = 4 + dir;
            allyFrameTick = timeSec * 7.5;
          }

          const showAllyAura =
            ally.titanPowerTimer > 0 ||
            (ally.regenerationTimer || 0) > 0 ||
            (ally.animState === 'CAST' && ally.animTimer > 0);

          const drewAlly = drawCompositeActor(
            ctx,
            atlas,
            90, // Distinct appearance: actor 90 (Shadow Champion / Dark Paladin with 24 animation states)
            allyStateIdx,
            allyFrameTick,
            ax,
            ay,
            ACTOR_SCALE * 0.98,
            showAllyAura,
            allyInterpolate
          );

          if (!drewAlly) {
            ctx.fillStyle = '#38BDF8';
            ctx.fillRect(ax - 8, ay - 12, 16, 20);
          }

          if (ally.hurtTimer > 0) {
            ctx.fillStyle = 'rgba(239, 68, 68, 0.3)';
            ctx.beginPath(); ctx.arc(ax, ay - 3, 12, 0, Math.PI * 2); ctx.fill();
          }
        },
      });

      labelOverlays.push(() => {
        ctx.font = '700 9px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#7DD3FC';
        ctx.fillText(`${companionName} · Ур.${ally.level}`, ax, ay - 21);

        const bw = 28;
        const bx = ax - bw / 2;
        const by = ay - 16;
        ctx.fillStyle = 'rgba(9, 13, 20, 0.88)';
        ctx.fillRect(bx - 1, by - 1, bw + 2, 4);
        const ratio = Math.max(0, ally.hp / Math.max(1, ally.maxHp));
        ctx.fillStyle = '#38BDF8';
        ctx.fillRect(bx, by, Math.round(bw * ratio), 2.5);
      });
    }

    // 8. Hero Бурхан (Fully animated actor 34 with all 28 animation states).
    {
      const { hero } = state;
      const hx = Math.round(hero.x * TILE_PX - camX + TILE_PX / 2);
      const hy = Math.round(hero.y * TILE_PX - camY + TILE_PX / 2);

      depthDrawables.push({
        sortY: hy + 7,
        draw: () => {
          const glow = ctx.createRadialGradient(hx, hy, 3, hx, hy, 44);
          glow.addColorStop(0, 'rgba(251, 191, 36, 0.14)');
          glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = glow;
          ctx.beginPath(); ctx.arc(hx, hy, 44, 0, Math.PI * 2); ctx.fill();

          if (hero.lightningShieldOn) {
            ctx.save();
            const pulse = 0.82 + Math.sin(timeSec * 8) * 0.12;
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
            ctx.lineWidth = 1.8;
            ctx.setLineDash([4, 2.5]);
            ctx.beginPath();
            ctx.arc(hx, hy - 2, 15 * pulse, timeSec * 2.4, timeSec * 2.4 + Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
          if (hero.titanPowerTimer > 0) {
            ctx.save();
            const pulse = 1 + Math.sin(timeSec * 5.5) * 0.08;
            const aura = ctx.createRadialGradient(hx, hy, 2, hx, hy, 20 * pulse);
            aura.addColorStop(0, 'rgba(251, 191, 36, 0.22)');
            aura.addColorStop(1, 'rgba(245, 158, 11, 0)');
            ctx.fillStyle = aura;
            ctx.beginPath(); ctx.arc(hx, hy, 20 * pulse, 0, Math.PI * 2); ctx.fill();
            ctx.restore();
          }

          ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
          ctx.beginPath(); ctx.ellipse(hx, hy + 8, 8, 3.2, 0, 0, Math.PI * 2); ctx.fill();

          const dirOff = HERO_DIR_OFFSET[hero.dir];
          const heroStates = atlas.actors[34];
          let actorStateIdx = dirOff; // 0..3 IDLE
          let frameTick = timeSec * 1.8;
          let heroInterpolate = true;

          if (hero.animState === 'CAST' && hero.animTimer > 0) {
            // Actor 34: 16..19 heavy AoE/leap slam (13f), 20..23 magic spell cast (10-12f), 24..27 ultimate sky-strike (9f)
            actorStateIdx =
              hero.animVariant === 'SKILL_HEAVY'
                ? 16 + dirOff
                : hero.animVariant === 'SKILL_ULT'
                ? 24 + dirOff
                : 20 + dirOff;
            const framesCount = heroStates?.[actorStateIdx]?.length || 1;
            const duration = Math.max(0.15, hero.animDuration || 0.64);
            const progress = Math.max(0, Math.min(0.999, (duration - hero.animTimer) / duration));
            frameTick = progress * framesCount;
            heroInterpolate = false;
          } else if (hero.animState === 'ATTACK' && hero.animTimer > 0) {
            // Actor 34: 12..15 7-frame sword attack
            actorStateIdx = 12 + dirOff;
            const framesCount = heroStates?.[actorStateIdx]?.length || 1;
            const duration = Math.max(0.15, hero.animDuration || 0.36);
            const progress = Math.max(0, Math.min(0.999, (duration - hero.animTimer) / duration));
            frameTick = progress * framesCount;
            heroInterpolate = false;
          } else if (hero.animState === 'HURT' || (hero.hurtTimer > 0 && hero.animTimer <= 0)) {
            // Actor 34: 8..11 hurt/guard stance
            actorStateIdx = 8 + dirOff;
            frameTick = timeSec * 8;
            heroInterpolate = false;
          } else if (hero.animState === 'WALK') {
            actorStateIdx = 4 + dirOff;
            frameTick = timeSec * 7.5;
          }

          const showHeroAura =
            hero.titanPowerTimer > 0 ||
            hero.lightningShieldOn ||
            (hero.regenerationTimer || 0) > 0 ||
            (hero.animState === 'CAST' && hero.animTimer > 0);

          const drewHero = drawCompositeActor(
            ctx,
            atlas,
            34,
            actorStateIdx,
            frameTick,
            hx,
            hy,
            ACTOR_SCALE,
            showHeroAura,
            heroInterpolate
          );

          if (!drewHero) {
            ctx.fillStyle = '#F59E0B';
            ctx.fillRect(hx - 8, hy - 12, 16, 20);
          }

          if (hero.hurtTimer > 0) {
            ctx.fillStyle = 'rgba(239, 68, 68, 0.35)';
            ctx.beginPath(); ctx.arc(hx, hy - 3, 13, 0, Math.PI * 2); ctx.fill();
          }
        },
      });
    }

    depthDrawables.sort((a, b) => a.sortY - b.sortY);
    for (const item of depthDrawables) {
      item.draw();
    }
    for (const drawLabel of labelOverlays) {
      drawLabel();
    }

    // 8. Spell & Slash Effects — procedural Canvas VFX; gameplay values remain untouched.
    for (const fx of state.effects) {
      const fxX = Math.round(fx.x * TILE_PX - camX + TILE_PX / 2);
      const fxY = Math.round(fx.y * TILE_PX - camY + TILE_PX / 2);
      const progress = Math.max(0, Math.min(1, 1 - fx.ttl / Math.max(0.01, fx.maxTtl)));
      const fade = Math.max(0, 1 - progress);
      const radius = fx.radius * TILE_PX * (0.18 + 0.82 * progress);
      const seed = fx.x * 17.13 + fx.y * 31.7;

      ctx.save();
      ctx.globalAlpha = fade;
      if (fx.kind === 'SLASH') {
        ctx.strokeStyle = '#FEF3C7';
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.arc(fxX, fxY, 12 + progress * 12, -0.9, 1.35);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(fxX, fxY, 17 + progress * 10, -0.65, 1.1);
        ctx.stroke();
      } else if (fx.kind === 'AVALANCHE') {
        // Earthquake: expanding impact ring, ground fractures and flying debris.
        ctx.strokeStyle = '#FBBF24';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)';
        ctx.lineWidth = 2;
        for (let i = 0; i < 8; i++) {
          const a = i * Math.PI / 4 + 0.16;
          const inner = radius * (0.28 + (i % 3) * 0.08);
          const outer = radius * (0.78 + (i % 2) * 0.12);
          ctx.beginPath();
          ctx.moveTo(fxX + Math.cos(a) * inner, fxY + Math.sin(a) * inner);
          ctx.lineTo(fxX + Math.cos(a + 0.12) * (inner + outer) / 2, fxY + Math.sin(a + 0.12) * (inner + outer) / 2);
          ctx.lineTo(fxX + Math.cos(a - 0.08) * outer, fxY + Math.sin(a - 0.08) * outer);
          ctx.stroke();
        }
        for (let i = 0; i < 12; i++) {
          const a = i * 2.399 + seed;
          const dist = radius * (0.35 + ((i * 7) % 11) / 14);
          const lift = Math.sin(progress * Math.PI) * (5 + (i % 4) * 3);
          ctx.fillStyle = i % 2 ? '#D6A65B' : '#FDE68A';
          ctx.save();
          ctx.translate(fxX + Math.cos(a) * dist, fxY + Math.sin(a) * dist - lift);
          ctx.rotate(a + progress * 4);
          ctx.fillRect(-2, -2, 4 + (i % 3), 4 + (i % 2));
          ctx.restore();
        }
      } else if (fx.kind === 'FIRE_NOVA') {
        // Fire nova: hot core, layered flame ring and outward sparks.
        const core = ctx.createRadialGradient(fxX, fxY, 2, fxX, fxY, Math.max(5, radius * 0.72));
        core.addColorStop(0, 'rgba(255, 245, 190, 0.92)');
        core.addColorStop(0.35, 'rgba(251, 146, 60, 0.58)');
        core.addColorStop(1, 'rgba(220, 38, 38, 0)');
        ctx.fillStyle = core;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radius * 0.72, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#FDBA74';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(fxX, fxY, radius, 0, Math.PI * 2);
        ctx.stroke();
        for (let i = 0; i < 18; i++) {
          const a = i * 2.399 + seed;
          const dist = radius * (0.35 + ((i * 13) % 17) / 20);
          const flicker = 0.55 + 0.45 * Math.sin(timeSec * 24 + i * 4);
          const sx = fxX + Math.cos(a) * dist;
          const sy = fxY + Math.sin(a) * dist - Math.sin(progress * Math.PI) * (5 + (i % 5) * 2);
          ctx.fillStyle = i % 3 === 0 ? '#FFF7AE' : i % 2 ? '#FB923C' : '#EF4444';
          ctx.beginPath();
          ctx.arc(sx, sy, (1.2 + (i % 3)) * flicker, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (fx.kind === 'ICE_LANCE') {
        // Crystal impact at the target, with a directional trail from the caster.
        const hx = state.hero.x * TILE_PX - camX + TILE_PX / 2;
        const hy = state.hero.y * TILE_PX - camY + TILE_PX / 2;
        const dx = fxX - hx, dy = fxY - hy;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len, uy = dy / len;
        const headX = fxX - ux * (1 - progress) * 30;
        const headY = fxY - uy * (1 - progress) * 30;
        ctx.strokeStyle = 'rgba(125, 211, 252, 0.72)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(hx + ux * 18, hy + uy * 18);
        ctx.lineTo(headX, headY);
        ctx.stroke();
        ctx.save();
        ctx.translate(headX, headY);
        ctx.rotate(Math.atan2(dy, dx));
        ctx.fillStyle = '#E0F2FE';
        ctx.strokeStyle = '#38BDF8';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(11, 0); ctx.lineTo(-5, -5); ctx.lineTo(-2, 0); ctx.lineTo(-5, 5); ctx.closePath();
        ctx.fill(); ctx.stroke();
        ctx.restore();
        for (let i = 0; i < 7; i++) {
          const a = i * 2.399 + seed;
          const dist = 5 + progress * 17 + (i % 3) * 3;
          ctx.fillStyle = '#BAE6FD';
          ctx.fillRect(fxX + Math.cos(a) * dist, fxY + Math.sin(a) * dist, 2, 2);
        }
      } else if (fx.kind === 'BLIZZARD') {
        // Frost field: layered ice circles, snow crystals and drifting flakes.
        ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
        ctx.beginPath(); ctx.arc(fxX, fxY, radius, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#7DD3FC';
        ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = 'rgba(186, 230, 253, 0.8)';
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * 0.62, timeSec * 1.5, timeSec * 1.5 + Math.PI * 1.6); ctx.stroke();
        for (let i = 0; i < 14; i++) {
          const a = i * 2.399 + seed;
          const dist = radius * (0.2 + ((i * 5) % 13) / 16);
          const sx = fxX + Math.cos(a + timeSec * 0.35) * dist;
          const sy = fxY + Math.sin(a + timeSec * 0.35) * dist + Math.sin(timeSec * 3 + i) * 3;
          ctx.fillStyle = i % 3 ? '#BAE6FD' : '#FFFFFF';
          ctx.beginPath(); ctx.arc(sx, sy, 1.2 + (i % 2), 0, Math.PI * 2); ctx.fill();
          if (i % 3 === 0) {
            ctx.beginPath(); ctx.moveTo(sx - 3, sy); ctx.lineTo(sx + 3, sy); ctx.moveTo(sx, sy - 3); ctx.lineTo(sx, sy + 3); ctx.stroke();
          }
        }
      } else if (fx.kind === 'LIGHTNING') {
        // Each triggered shield pulse draws jagged bolts radiating through its area.
        for (let i = 0; i < 7; i++) {
          const a = i * Math.PI * 2 / 7 + timeSec * 2.5;
          const ex = fxX + Math.cos(a) * radius;
          const ey = fxY + Math.sin(a) * radius;
          const nx = -Math.sin(a), ny = Math.cos(a);
          ctx.strokeStyle = i % 2 ? '#7DD3FC' : '#E0F2FE';
          ctx.lineWidth = 1.5 + (i % 2);
          ctx.beginPath(); ctx.moveTo(fxX, fxY);
          for (let s = 1; s < 5; s++) {
            const t = s / 5;
            const jitter = Math.sin(timeSec * 38 + i * 7 + s * 13) * 7;
            ctx.lineTo(fxX + Math.cos(a) * radius * t + nx * jitter, fxY + Math.sin(a) * radius * t + ny * jitter);
          }
          ctx.lineTo(ex, ey); ctx.stroke();
        }
        ctx.strokeStyle = 'rgba(125, 211, 252, 0.9)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * (0.45 + progress * 0.55), 0, Math.PI * 2); ctx.stroke();
      } else if (fx.kind === 'LEVEL_UP') {
        // Titan's Might activation: radiant golden pulse and orbiting sparks.
        const pulse = 1 + Math.sin(timeSec * 18) * 0.12;
        const glow = ctx.createRadialGradient(fxX, fxY, 2, fxX, fxY, radius * 1.8);
        glow.addColorStop(0, 'rgba(253, 230, 138, 0.7)');
        glow.addColorStop(1, 'rgba(245, 158, 11, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * 1.8, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#FDE68A';
        ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * pulse, timeSec * 3, timeSec * 3 + Math.PI * 2); ctx.stroke();
        for (let i = 0; i < 12; i++) {
          const a = i * Math.PI / 6 + timeSec * 2;
          const dist = radius * (0.45 + progress * 0.55);
          ctx.fillStyle = '#FBBF24';
          ctx.beginPath(); ctx.arc(fxX + Math.cos(a) * dist, fxY + Math.sin(a) * dist, 1.7, 0, Math.PI * 2); ctx.fill();
        }
      } else if (fx.kind === 'ARCANE') {
        const glow = ctx.createRadialGradient(fxX, fxY, 1, fxX, fxY, radius * 1.8);
        glow.addColorStop(0, 'rgba(216, 180, 254, 0.9)');
        glow.addColorStop(0.45, 'rgba(147, 51, 234, 0.45)');
        glow.addColorStop(1, 'rgba(88, 28, 135, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * 1.8, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#E9D5FF'; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * (0.35 + progress), 0, Math.PI * 2); ctx.stroke();
        for (let i = 0; i < 10; i++) {
          const angle = i * Math.PI * 2 / 10 + timeSec * 3;
          const dist = radius * (0.35 + progress * 0.65);
          ctx.fillStyle = i % 2 ? '#C084FC' : '#F3E8FF';
          ctx.beginPath(); ctx.arc(fxX + Math.cos(angle) * dist, fxY + Math.sin(angle) * dist, 1.5 + (i % 2), 0, Math.PI * 2); ctx.fill();
        }
      } else if (fx.kind === 'SHADOW') {
        ctx.strokeStyle = 'rgba(192, 132, 252, 0.9)'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.ellipse(fxX, fxY, radius * (0.35 + progress), radius * (0.2 + progress * 0.65), 0, 0, Math.PI * 2); ctx.stroke();
        for (let i = 0; i < 12; i++) {
          const angle = i * 2.399 + seed;
          const dist = radius * (0.25 + progress * 0.75);
          ctx.fillStyle = i % 2 ? 'rgba(88, 28, 135, 0.9)' : 'rgba(233, 213, 255, 0.95)';
          ctx.beginPath(); ctx.arc(fxX + Math.cos(angle) * dist, fxY + Math.sin(angle) * dist, 1.5 + progress * 2, 0, Math.PI * 2); ctx.fill();
        }
      } else if (fx.kind === 'REGEN') {
        ctx.strokeStyle = 'rgba(110, 231, 183, 0.95)'; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(fxX, fxY, radius * (0.45 + progress * 0.7), 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = '#D1FAE5'; ctx.lineWidth = 2;
        const cross = 4 + progress * 4;
        ctx.beginPath(); ctx.moveTo(fxX - cross, fxY); ctx.lineTo(fxX + cross, fxY); ctx.moveTo(fxX, fxY - cross); ctx.lineTo(fxX, fxY + cross); ctx.stroke();
      } else if (fx.kind === 'HEAL') {
        ctx.strokeStyle = '#34D399';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(fxX, fxY, 11 + progress * 12, 0, Math.PI * 2); ctx.stroke();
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

    // 10. Compact Top-Right Minimap (76px max)
    {
      const mmMax = 76;
      const cell = Math.max(1.4, Math.min(2.4, mmMax / Math.max(map.w, map.h)));
      const mmW = Math.round(map.w * cell);
      const mmH = Math.round(map.h * cell);
      const mmX = W - mmW - 10;
      const mmY = 10;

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
  }, [state, atlas, maps, renderTick, textureTick, viewSize]);

  return (
    <div ref={containerRef} className="w-full h-full relative">
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
};
