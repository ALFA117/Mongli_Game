"use client";

import { useEffect, useRef } from "react";

/**
 * Ambient layer for the landing: slow crimson fog and drifting ash / memory
 * dust behind the content (canvas 2D, no extra dependencies).
 *
 * - Sits behind everything (fixed, z-index -1, pointer-events none, aria-hidden).
 * - Dimmer behind the centered content column, stronger at the empty edges.
 * - prefers-reduced-motion: draws a single static frame.
 * - Pauses when the tab is hidden or the canvas is offscreen.
 * - devicePixelRatio capped at 2; particle count scales with the viewport.
 * - The fog lives on its own low-resolution canvas that the browser stretches,
 *   repainted at about 20 fps; only the dust is redrawn every frame. On devices
 *   that cannot keep up (no GPU), the dust count and fog rate drop.
 */

type RGB = [number, number, number];

interface Mote {
  x: number;
  y: number;
  r: number;
  depth: number;
  vy: number;
  sway: number;
  phase: number;
  twinkle: number;
  alpha: number;
  ember: boolean;
}

interface Wisp {
  ax: number;
  ay: number;
  rf: number;
  sx: number;
  sy: number;
  phase: number;
  alpha: number;
  bone: boolean;
}

const FALLBACK = {
  bone: [229, 222, 201] as RGB, // --color-bone
  glow: [255, 26, 26] as RGB, // --color-glow-red
  accent: [179, 0, 0] as RGB, // --noir-accent
};

// Wisp anchors (fractions of the viewport) favour the sides and the bottom,
// where the layout is empty, so the fog stays out of the way of the copy.
const WISPS: Wisp[] = [
  { ax: 0.08, ay: 0.3, rf: 0.42, sx: 0.12, sy: 0.09, phase: 0.0, alpha: 0.22, bone: false },
  { ax: 0.93, ay: 0.62, rf: 0.46, sx: 0.1, sy: 0.12, phase: 1.7, alpha: 0.2, bone: false },
  { ax: 0.5, ay: 1.05, rf: 0.55, sx: 0.08, sy: 0.085, phase: 3.1, alpha: 0.17, bone: false },
  { ax: 0.78, ay: 0.08, rf: 0.34, sx: 0.14, sy: 0.07, phase: 4.4, alpha: 0.06, bone: true },
  { ax: 0.2, ay: 0.85, rf: 0.36, sx: 0.11, sy: 0.12, phase: 5.2, alpha: 0.055, bone: true },
];

const FOG_SCALE = 0.2;
const FOG_STEP = 1 / 24; // min. seconds between fog repaints (~20 fps at 60 Hz)
const FOG_STEP_LOW = 1 / 12;
const DUST_STEP_LOW = 1 / 24; // low-power mode redraws the dust at ~24 fps
const LOW_POWER_FACTOR = 0.6;

function readColor(name: string, fallback: RGB): RGB {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const m = /^#([0-9a-f]{6})$/i.exec(v);
    if (!m) return fallback;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  } catch {
    return fallback;
  }
}

function makeSprite(rgb: RGB, size: number, core: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d");
  if (!g) return c;
  const h = size / 2;
  const grad = g.createRadialGradient(h, h, 0, h, h, h);
  const [r, gr, b] = rgb;
  grad.addColorStop(0, `rgba(${r},${gr},${b},1)`);
  grad.addColorStop(core, `rgba(${r},${gr},${b},0.55)`);
  grad.addColorStop(1, `rgba(${r},${gr},${b},0)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return c;
}

function smoothstep(a: number, b: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// Deterministic pseudo-random so the static (reduced-motion) frame is stable.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export default function NoirAmbient() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fogRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const fog = fogRef.current;
    if (!canvas || !fog) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const bone = readColor("--color-bone", FALLBACK.bone);
    const glow = readColor("--color-glow-red", FALLBACK.glow);
    const accent = readColor("--noir-accent", FALLBACK.accent);

    const boneSprite = makeSprite(bone, 32, 0.25);
    const emberSprite = makeSprite(glow, 64, 0.12);

    const fctx = fog.getContext("2d");

    const rand = rng(117);
    let w = 0;
    let h = 0;
    let motes: Mote[] = [];
    let raf = 0;
    let last = 0;
    let time = 0;
    let fogDue = Infinity; // time since the last fog repaint (Infinity = repaint now)
    let avgDt = 1 / 60;
    let samples = 0;
    let lowPower = false;
    let pending = 0;
    let visible = !document.hidden;
    let onscreen = true;
    const pointer = { x: 0, y: 0, tx: 0, ty: 0 };

    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reduced = mq.matches;

    const spawn = (anywhere: boolean): Mote => {
      const depth = 0.35 + rand() * 0.65;
      const kind = rand();
      const ember = kind < 0.17;
      // A few big, faint out-of-focus specks give the dust some depth.
      const bokeh = !ember && kind > 0.92;
      return {
        x: rand() * w,
        y: anywhere ? rand() * h : h + 30 + rand() * 40,
        r: ember ? 1 + rand() * 1.4 : bokeh ? 2.6 + rand() * 3 : 0.6 + rand() * 1.2 * depth,
        depth: bokeh ? 1 : depth,
        vy: bokeh ? 4 + rand() * 5 : (ember ? 10 : 5) + rand() * 12 * depth,
        sway: 4 + rand() * 12,
        phase: rand() * Math.PI * 2,
        twinkle: 0.4 + rand() * 1.4,
        alpha: ember ? 0.6 + rand() * 0.35 : bokeh ? 0.1 + rand() * 0.1 : 0.3 + rand() * 0.4,
        ember,
      };
    };

    const targetCount = () => {
      const area = w * h;
      const n = Math.min(160, Math.max(32, area / 7500));
      return Math.round(lowPower ? n * LOW_POWER_FACTOR : n);
    };

    const fitMotes = () => {
      const n = targetCount();
      if (motes.length > n) motes = motes.slice(0, n);
      while (motes.length < n) motes.push(spawn(true));
    };

    const resize = () => {
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (!cw || !ch) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = w;
      const ph = h;
      w = cw;
      h = ch;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fog.width = Math.max(1, Math.ceil(w * FOG_SCALE));
      fog.height = Math.max(1, Math.ceil(h * FOG_SCALE));
      fogDue = Infinity;

      if (pw && ph) {
        for (const m of motes) {
          m.x *= w / pw;
          m.y *= h / ph;
        }
      }
      fitMotes();
    };

    const drawFog = (t: number) => {
      if (!fctx) return;
      const fw = fog.width;
      const fh = fog.height;
      fctx.clearRect(0, 0, fw, fh);
      const big = Math.max(fw, fh);
      for (const wp of WISPS) {
        const x = (wp.ax + Math.sin(t * wp.sx + wp.phase) * 0.11) * fw;
        const y = (wp.ay + Math.cos(t * wp.sy + wp.phase * 1.3) * 0.085) * fh;
        const r = big * wp.rf * (1 + Math.sin(t * 0.15 + wp.phase) * 0.12);
        const a = wp.alpha * (0.72 + Math.sin(t * 0.23 + wp.phase * 2) * 0.28);
        const [cr, cg, cb] = wp.bone ? bone : accent;
        const g = fctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, `rgba(${cr},${cg},${cb},${a})`);
        g.addColorStop(0.55, `rgba(${cr},${cg},${cb},${a * 0.35})`);
        g.addColorStop(1, `rgba(${cr},${cg},${cb},0)`);
        fctx.fillStyle = g;
        fctx.fillRect(0, 0, fw, fh);
      }
    };

    const draw = (dt: number) => {
      fogDue += dt;
      if (fogDue >= (lowPower ? FOG_STEP_LOW : FOG_STEP)) {
        fogDue = 0;
        drawFog(time);
      }
      ctx.clearRect(0, 0, w, h);

      pointer.x += (pointer.tx - pointer.x) * 0.04;
      pointer.y += (pointer.ty - pointer.y) * 0.04;

      // Dim behind the centered content column, full strength at the edges.
      const cx = w / 2;
      const half = Math.min(w / 2, 440);
      const inner = half * 0.35;
      const outer = half * 1.05;

      for (const m of motes) {
        if (dt > 0) {
          m.y -= m.vy * dt;
          if (m.y < -30) {
            Object.assign(m, spawn(false));
          }
        }
        const sx = Math.sin(time * 0.35 * m.twinkle + m.phase) * m.sway;
        const x = m.x + sx + pointer.x * m.depth * 14;
        const y = m.y + pointer.y * m.depth * 10;
        const mask = 0.35 + 0.65 * smoothstep(inner, outer, Math.abs(x - cx));
        const tw = 0.55 + 0.45 * Math.sin(time * m.twinkle + m.phase);
        const flick = m.ember ? 0.8 + 0.2 * Math.sin(time * 9 + m.phase * 3) : 1;
        const a = m.alpha * tw * flick * mask;
        if (a < 0.01) continue;
        ctx.globalAlpha = a;
        const s = m.ember ? m.r * 8 : m.r * 5;
        ctx.drawImage(m.ember ? emberSprite : boneSprite, x - s / 2, y - s / 2, s, s);
      }
      ctx.globalAlpha = 1;
    };

    const frame = (now: number) => {
      raf = 0;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      time += dt;
      if (dt > 0 && !lowPower) {
        // If the page cannot hold ~40 fps for a few seconds, lighten the layer.
        avgDt += (dt - avgDt) * 0.05;
        samples++;
        if (samples > 120 && avgDt > 1 / 40) {
          lowPower = true;
          fitMotes();
        }
      }
      pending += dt;
      if (!lowPower || pending >= DUST_STEP_LOW) {
        draw(pending);
        pending = 0;
      }
      schedule();
    };

    const running = () => visible && onscreen && !reduced;

    const schedule = () => {
      if (!raf && running()) raf = requestAnimationFrame(frame);
    };

    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
      pending = 0;
    };

    const renderStatic = () => {
      // Reduced motion: one calm frame (fog mid-drift, dust where it was
      // seeded). Otherwise (paused and resized) redraw the current pose.
      if (reduced) time = 12;
      fogDue = Infinity;
      draw(0);
    };

    const sync = () => {
      if (running()) schedule();
      else {
        stop();
        if (reduced) renderStatic();
      }
    };

    resize();
    sync();
    if (!reduced && !raf) renderStatic();

    const ro = new ResizeObserver(() => {
      resize();
      if (!running()) renderStatic();
    });
    ro.observe(canvas);

    const io = new IntersectionObserver((entries) => {
      onscreen = entries.some((e) => e.isIntersecting);
      sync();
    });
    io.observe(canvas);

    const onVisibility = () => {
      visible = !document.hidden;
      sync();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const onMotion = () => {
      reduced = mq.matches;
      sync();
    };
    mq.addEventListener("change", onMotion);

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      pointer.tx = (e.clientX / (w || 1) - 0.5) * 2;
      pointer.ty = (e.clientY / (h || 1) - 0.5) * 2;
    };
    window.addEventListener("pointermove", onMove, { passive: true });

    return () => {
      stop();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      mq.removeEventListener("change", onMotion);
      window.removeEventListener("pointermove", onMove);
    };
  }, []);

  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0" style={{ zIndex: -1 }}>
      <canvas ref={fogRef} className="absolute inset-0 block h-full w-full" />
      <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" />
    </div>
  );
}
