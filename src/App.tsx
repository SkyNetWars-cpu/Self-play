import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GameCanvas } from './components/GameCanvas';
import { GameHud } from './components/GameHud';
import { soundFx } from './engine/audio';
import { computeHumanBotAction, createBotMemory, HumanBotMemory } from './engine/humanBot';
import { createInitialSimulation, stepSimulation } from './engine/rpgEngine';
import {
  AtlasData,
  GameDatabase,
  GameWindow,
  MapData,
  SimulationState,
} from './types/game';

interface GameAssets {
  atlas: AtlasData;
  maps: MapData[];
  db: GameDatabase;
}

export default function App() {
  const [assets, setAssets] = useState<GameAssets | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openWindow, setOpenWindow] = useState<GameWindow>('NONE');
  const [muted, setMuted] = useState(false);
  const [logoError, setLogoError] = useState(false);
  const [renderTick, setRenderTick] = useState(0);

  const simRef = useRef<SimulationState | null>(null);
  const botMemRef = useRef<HumanBotMemory>(createBotMemory());

  useEffect(() => {
    let cancelled = false;
    async function loadAll() {
      try {
        const [atlasRes, mapsRes, dbRes] = await Promise.all([
          fetch('/game/atlas.json'),
          fetch('/game/maps.json'),
          fetch('/game/db.json'),
        ]);
        if (!atlasRes.ok || !mapsRes.ok || !dbRes.ok) {
          throw new Error('Не удалось загрузить игровые ресурсы.');
        }
        const [atlas, maps, db] = (await Promise.all([
          atlasRes.json(),
          mapsRes.json(),
          dbRes.json(),
        ])) as [AtlasData, MapData[], GameDatabase];

        if (cancelled) return;
        simRef.current = createInitialSimulation(maps, db);
        botMemRef.current = createBotMemory();
        setAssets({ atlas, maps, db });
        setRenderTick((t) => t + 1);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Ошибка загрузки данных.');
        }
      }
    }
    loadAll();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!assets) return;
    let rafId = 0;
    let lastTime = performance.now();
    let uiAccum = 0;

    const frame = (now: number) => {
      const rawDt = Math.min(0.08, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const sim = simRef.current;
      if (sim && sim.phase === 'PLAYING') {
        const totalDt = rawDt * sim.speedMultiplier;
        const subStep = 0.035;
        let remaining = totalDt;

        while (remaining > 0.0001) {
          const dt = Math.min(subStep, remaining);
          remaining -= dt;
          const chosenKey = computeHumanBotAction(
            sim,
            assets.maps,
            assets.db,
            botMemRef.current,
            dt
          );
          stepSimulation(sim, assets.maps, assets.db, dt, chosenKey);
        }

        uiAccum += rawDt;
        if (uiAccum >= 0.04) {
          uiAccum = 0;
          setRenderTick((t) => t + 1);
        }
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [assets]);

  const handleStartGame = useCallback(() => {
    if (!simRef.current) return;
    simRef.current.phase = 'PLAYING';
    setRenderTick((t) => t + 1);
  }, []);

  const handleRestart = useCallback(() => {
    if (!assets) return;
    const fresh = createInitialSimulation(assets.maps, assets.db);
    fresh.phase = 'PLAYING';
    simRef.current = fresh;
    botMemRef.current = createBotMemory();
    setOpenWindow('NONE');
    setRenderTick((t) => t + 1);
  }, [assets]);

  const handleTogglePause = useCallback(() => {
    const sim = simRef.current;
    if (!sim) return;
    if (sim.phase === 'PLAYING') sim.phase = 'PAUSED';
    else if (sim.phase === 'PAUSED') sim.phase = 'PLAYING';
    setRenderTick((t) => t + 1);
  }, []);

  const handleSetSpeed = useCallback((speed: 1 | 2 | 4) => {
    if (!simRef.current) return;
    simRef.current.speedMultiplier = speed;
    setRenderTick((t) => t + 1);
  }, []);

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      soundFx.muted = next;
      return next;
    });
  }, []);

  if (loadError) {
    return (
      <div className="fixed inset-0 flex items-center justify-center p-6 bg-[#070A0F]">
        <div className="max-w-md w-full bg-[#0E141D] border border-slate-800 rounded-lg p-6 space-y-3">
          <h1 className="font-display text-lg font-bold text-rose-400">Ошибка загрузки</h1>
          <p className="text-sm text-slate-300">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!assets || !simRef.current) {
    return (
      <div className="fixed inset-0 flex items-center justify-center p-6 bg-[#070A0F]">
        <div className="text-center space-y-2">
          <div className="font-display text-2xl font-bold text-amber-400">Бурхан</div>
          <p className="text-sm text-slate-400">Подготовка мира и текстур высокого разрешения...</p>
        </div>
      </div>
    );
  }

  const sim = simRef.current;

  return (
    <div className="fixed inset-0 overflow-hidden bg-[#070A0F] select-none">
      {/* Full-Screen HD Game World Canvas */}
      <GameCanvas
        state={sim}
        atlas={assets.atlas}
        maps={assets.maps}
        renderTick={renderTick}
      />

      {/* Full-Screen Title Menu Overlay */}
      {sim.phase === 'TITLE_MENU' && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#070A0F]/80 backdrop-blur-sm p-6">
          <div className="max-w-md w-full bg-[#0D121B]/95 border border-[#B48E4A]/50 rounded-lg p-8 text-center space-y-6 shadow-2xl">
            <div className="h-28 flex items-center justify-center">
              {!logoError ? (
                <img
                  src="/game/imgs/logo1.png"
                  alt="Бурхан — Убийца Демонов"
                  referrerPolicy="no-referrer"
                  onError={() => setLogoError(true)}
                  className="max-h-full w-auto object-contain pixelated"
                />
              ) : (
                <h1 className="font-display text-3xl font-bold text-amber-400">Бурхан</h1>
              )}
            </div>

            <div className="space-y-2">
              <h1 className="font-display text-xl font-bold text-amber-100 [text-wrap:balance]">
                Бурхан — Убийца Демонов
              </h1>
              <p className="text-sm text-slate-300 leading-relaxed">
                Автономная RPG с адаптивным искусственным интеллектом. Герой сам берёт и сдаёт
                задания, сражается, собирает травы и трофеи, торгует и исследует 48 локаций.
              </p>
            </div>

            <button
              type="button"
              onClick={handleStartGame}
              className="w-full py-3 px-6 text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-md transition-colors"
            >
              Начать игру
            </button>
          </div>
        </div>
      )}

      {/* Authentic In-Game RPG HUD */}
      {sim.phase !== 'TITLE_MENU' && (
        <GameHud
          state={sim}
          db={assets.db}
          maps={assets.maps}
          openWindow={openWindow}
          onSelectWindow={setOpenWindow}
          onTogglePause={handleTogglePause}
          onSetSpeed={handleSetSpeed}
          onToggleMute={handleToggleMute}
          onRestart={handleRestart}
          muted={muted}
        />
      )}

      {/* Victory Overlay */}
      {sim.phase === 'VICTORY' && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#070A0F]/80 backdrop-blur-sm p-6">
          <div className="max-w-md w-full bg-[#0D121B]/95 border border-[#B48E4A]/60 rounded-lg p-8 text-center space-y-5 shadow-2xl">
            <h1 className="font-display text-2xl font-bold text-amber-300">Победа!</h1>
            <p className="text-sm text-slate-300 leading-relaxed">
              Бурхан выполнил все задания и одолел Тень в Небытии. Игра пройдена без участия игрока.
            </p>
            <div className="grid grid-cols-2 gap-2 text-left text-xs">
              {[
                ['Уровень', sim.hero.level],
                ['Время', `${Math.floor(sim.elapsedSec / 60)} мин ${Math.floor(sim.elapsedSec % 60)} с`],
                ['Побеждено врагов', sim.hero.kills],
                ['Смертей', sim.hero.deaths],
                ['Золото', sim.hero.gold],
                ['Локаций открыто', sim.visitedMaps.length],
              ].map(([label, value]) => (
                <div key={String(label)} className="bg-[#090D14] border border-slate-800 rounded px-3 py-2">
                  <div className="text-[11px] text-slate-400">{label}</div>
                  <div className="font-mono-num font-semibold text-slate-100 tabular-nums">{value}</div>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={handleRestart}
              className="w-full py-3 px-6 text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-md transition-colors"
            >
              Начать заново
            </button>
          </div>
        </div>
      )}

      {/* Pause Overlay */}
      {sim.phase === 'PAUSED' && openWindow === 'NONE' && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black/50 pointer-events-none">
          <div className="pointer-events-auto bg-[#0C1119]/95 border border-[#B48E4A]/50 rounded-lg px-8 py-6 text-center space-y-4 shadow-2xl">
            <div className="font-display text-xl font-bold text-amber-100">Пауза</div>
            <button
              type="button"
              onClick={handleTogglePause}
              className="px-6 py-2 text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-md transition-colors"
            >
              Продолжить
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
