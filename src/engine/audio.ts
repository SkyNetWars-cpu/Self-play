class SoundEngine {
  private ctx: AudioContext | null = null;
  public muted = false;

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private tone(
    freq: number,
    endFreq: number,
    duration: number,
    type: OscillatorType = 'triangle',
    gainVal = 0.06
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), ctx.currentTime + duration);
      gain.gain.setValueAtTime(gainVal, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + duration);
    } catch {
      // Audio context may be blocked before first user gesture
    }
  }

  slash() {
    this.tone(360, 140, 0.08, 'sawtooth', 0.04);
  }
  crit() {
    this.tone(540, 210, 0.12, 'square', 0.05);
  }
  hit() {
    this.tone(170, 75, 0.09, 'sine', 0.05);
  }
  spell() {
    this.tone(420, 760, 0.18, 'triangle', 0.05);
  }
  potion() {
    this.tone(520, 880, 0.14, 'sine', 0.05);
  }
  loot() {
    this.tone(660, 990, 0.1, 'triangle', 0.045);
  }
  levelUp() {
    this.tone(440, 880, 0.25, 'triangle', 0.07);
    setTimeout(() => this.tone(660, 1320, 0.3, 'triangle', 0.07), 120);
  }
  portal() {
    this.tone(240, 620, 0.22, 'sine', 0.05);
  }
}

export const soundFx = new SoundEngine();
