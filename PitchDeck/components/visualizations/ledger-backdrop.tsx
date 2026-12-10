"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

/** Colour story for the backdrop. `electric` follows the reference; `brand` keeps the deck's gold. */
export type LedgerPalette = "electric" | "brand";

type Rgb = [number, number, number];

type Palette = {
  /** Base field behind the slabs */
  field: Rgb;
  /** Ambient glow pooled around the chain */
  haze: Rgb;
  /** Broad slab face, lit edge (left) to shadow edge (right) */
  face: [Rgb, Rgb, Rgb, Rgb, Rgb];
  /** Extra light pooled at the foot of each slab */
  foot: Rgb;
  /** Glowing spine down the lit edge: bright, mid, fade-out */
  spine: [Rgb, Rgb, Rgb];
  /** Thin return line on the shadow edge */
  edge: Rgb;
  speck: Rgb;
  /** Canvas shadow colour used for the bloom */
  bloom: string;
};

const PALETTES: Record<LedgerPalette, Palette> = {
  electric: {
    field: [3, 5, 14],
    haze: [38, 70, 220],
    face: [
      [26, 120, 205],
      [46, 88, 238],
      [20, 42, 196],
      [10, 18, 116],
      [5, 8, 72],
    ],
    foot: [86, 120, 255],
    spine: [[176, 250, 240], [46, 222, 214], [20, 150, 165]],
    edge: [130, 225, 235],
    speck: [236, 248, 255],
    bloom: "rgba(40, 200, 220, 0.55)",
  },
  brand: {
    field: [8, 8, 10],
    haze: [201, 164, 92],
    face: [
      [122, 96, 52],
      [96, 74, 38],
      [58, 44, 22],
      [32, 25, 14],
      [18, 16, 12],
    ],
    foot: [201, 164, 92],
    spine: [[240, 222, 176], [201, 164, 92], [143, 110, 49]],
    edge: [233, 208, 150],
    speck: [243, 238, 226],
    bloom: "rgba(201, 164, 92, 0.5)",
  },
};

const SLAB_COUNT = 20;
/** Perspective falloff — how quickly slabs shrink as they recede */
const DEPTH = 0.06;
/** Slabs per second drifting toward the viewer, near edge to left */
const DRIFT = 0.3;
const SPECKS_PER_SLAB = 40;
const SPRITE_VARIANTS = 3;

const rgba = (c: Rgb, a: number) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;

/** Deterministic PRNG so client renders stay stable across re-mounts */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

type Speck = {
  x: number; // 0..1 across the slab, bunched toward the lit spine
  y: number;
  r: number; // pixels at unit scale
  base: number; // resting alpha
  phase: number;
  speed: number; // twinkle rate
  rise: number; // fraction of slab height climbed per second
};

type Slab = {
  u: number; // depth coordinate: < 0 leaving left, SLAB_COUNT arriving from the dark
  hMul: number;
  yJit: number;
  variant: number;
  specks: Speck[];
};

/**
 * Ambient ledger backdrop: a chain of tall, rounded slabs receding to the
 * right, each with a glowing spine scattered with slowly rising specks —
 * records travelling along a chain. Drawn in canvas and modelled on a
 * full-bleed motion backdrop; the composition keeps the centre dark so
 * foreground text stays readable. Pauses when the tab is hidden and
 * renders a single still frame under reduced motion.
 */
export function LedgerBackdrop({
  palette = "electric",
  /** 1 for hero slides, a low value to keep content slides legible */
  intensity = 1,
  /** Darken the centre behind centred hero text */
  focus = false,
  className,
}: {
  palette?: LedgerPalette;
  intensity?: number;
  focus?: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const P = PALETTES[palette];
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    const rand = mulberry32(41);
    const slabs: Slab[] = Array.from({ length: SLAB_COUNT }, (_, i) => ({
      u: i,
      hMul: 0.93 + rand() * 0.14,
      yJit: rand() * 0.04,
      variant: Math.floor(rand() * SPRITE_VARIANTS),
      specks: Array.from({ length: SPECKS_PER_SLAB }, () => ({
        x: 0.02 + rand() * rand() * 0.2,
        y: rand(),
        r: 0.7 + rand() * 1.5,
        base: 0.3 + rand() * 0.6,
        phase: rand() * Math.PI * 2,
        speed: 0.6 + rand() * 1.6,
        rise: 0.012 + rand() * 0.03,
      })),
    }));

    let width = 0;
    let height = 0;
    let baseW = 0;
    let pad = 0;
    let field: HTMLCanvasElement | null = null;
    const sprites: HTMLCanvasElement[] = [];
    let raf = 0;
    let last = performance.now();
    let running = false;

    // One bright pulse climbing a spine at a time — a record being committed.
    // All pulse times are in seconds on the render clock (`render(now / 1000)`).
    type Pulse = { slab: Slab; t: number };
    let pulse: Pulse | null = null;
    let nextPulseAt = 1.4;

    const scaleOf = (u: number) => 1 / (1 + DEPTH * u);
    const xOf = (u: number) =>
      -baseW * 0.5 +
      (baseW * 1.32 * u) / (1 + DEPTH * u);

    /** Paint the static field: base colour plus two pooled glows */
    const paintField = (dpr: number) => {
      field = document.createElement("canvas");
      field.width = Math.max(1, Math.round(width * dpr));
      field.height = Math.max(1, Math.round(height * dpr));
      const g = field.getContext("2d");
      if (!g) return;
      g.scale(dpr, dpr);
      g.fillStyle = rgba(P.field, 1);
      g.fillRect(0, 0, width, height);

      const glow = (
        x: number,
        y: number,
        radius: number,
        strength: number
      ) => {
        const grad = g.createRadialGradient(x, y, 0, x, y, radius);
        grad.addColorStop(0, rgba(P.haze, strength));
        grad.addColorStop(0.45, rgba(P.haze, strength * 0.35));
        grad.addColorStop(1, rgba(P.haze, 0));
        g.fillStyle = grad;
        g.fillRect(0, 0, width, height);
      };
      glow(width * 0.24, height * 0.6, Math.max(width, height) * 0.7, 0.3);
      glow(width * 0.5, height * 1.1, width * 0.65, 0.2);
    };

    /** Pre-render one slab at unit scale; per frame it is only scaled and placed */
    const makeSprite = (variant: number, dpr: number) => {
      const bw = baseW;
      const bh = height * 0.9;
      const c = document.createElement("canvas");
      c.width = Math.ceil((bw + pad * 2) * dpr);
      c.height = Math.ceil((bh + pad * 2) * dpr);
      const g = c.getContext("2d");
      if (!g) return c;
      g.scale(dpr, dpr);
      g.translate(pad, pad);

      const r = bw * 0.36;
      // Nearer slabs catch a little more light
      const lift = (SPRITE_VARIANTS - 1 - variant) * 0.05;
      const lit = P.face.map((stop, i) =>
        stop.map((v, ch) => Math.round(v + (P.spine[1][ch] - v) * lift * (1 - i / 4)))
      ) as [Rgb, Rgb, Rgb, Rgb, Rgb];

      // Bloom around the whole slab, biased toward the lit edge
      g.shadowColor = P.bloom;
      g.shadowBlur = bw * 0.55;
      g.shadowOffsetX = -bw * 0.12;
      g.fillStyle = rgba(P.face[2], 1);
      roundedRect(g, 0, 0, bw, bh, r);
      g.fill();
      g.fill();
      g.shadowColor = "transparent";
      g.shadowBlur = 0;
      g.shadowOffsetX = 0;

      // Broad face
      const face = g.createLinearGradient(0, 0, bw, 0);
      lit.forEach((stop, i) => face.addColorStop(i / 4, rgba(stop, 1)));
      g.fillStyle = face;
      roundedRect(g, 0, 0, bw, bh, r);
      g.fill();

      // Shade toward the top, light pooled at the foot
      const shade = g.createLinearGradient(0, 0, 0, bh);
      shade.addColorStop(0, "rgba(0, 0, 0, 0.42)");
      shade.addColorStop(0.55, "rgba(0, 0, 0, 0)");
      shade.addColorStop(1, rgba(P.foot, 0.2));
      g.fillStyle = shade;
      roundedRect(g, 0, 0, bw, bh, r);
      g.fill();

      // Spine along the lit edge
      g.save();
      roundedRect(g, 0, 0, bw, bh, r);
      g.clip();
      const spine = g.createLinearGradient(0, 0, bw * 0.11, 0);
      spine.addColorStop(0, rgba(P.spine[0], 1));
      spine.addColorStop(0.45, rgba(P.spine[1], 1));
      spine.addColorStop(1, rgba(P.spine[2], 0));
      g.fillStyle = spine;
      g.fillRect(0, 0, bw * 0.11, bh);
      g.restore();

      // Return line on the shadow edge
      g.strokeStyle = rgba(P.edge, 0.45);
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(bw - 0.6, r);
      g.lineTo(bw - 0.6, bh - r);
      g.stroke();

      return c;
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = rect.width;
      height = rect.height;
      baseW = Math.min(Math.max(width * 0.075, height * 0.07, 40), 150);
      pad = baseW * 0.8;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintField(dpr);
      sprites.length = 0;
      for (let v = 0; v < SPRITE_VARIANTS; v++) {
        sprites.push(makeSprite(v, dpr));
      }
      if (reduceMotion) render(0, 0);
    };

    const render = (t: number, dt: number) => {
      if (!field) return;
      ctx.globalAlpha = 1;
      ctx.drawImage(field, 0, 0, width, height);

      // Far slabs first so nearer ones overlap them
      const order = slabs.slice().sort((a, b) => b.u - a.u);
      for (const slab of order) {
        // Fades in as it arrives from the dark; it leaves cropped by the frame
        const alpha = Math.min(Math.max((19.4 - slab.u) / 6, 0), 1);
        if (alpha < 0.02) continue;

        const s = scaleOf(slab.u);
        const w = baseW * s;
        const h = height * 0.9 * s * slab.hMul;
        const x = xOf(slab.u);
        const y = height * (0.96 + slab.yJit) - h;
        const sprite = sprites[slab.variant];
        if (!sprite) continue;

        ctx.globalAlpha = alpha;
        ctx.drawImage(
          sprite,
          x - pad * s,
          y - pad * s,
          (baseW + pad * 2) * s,
          (height * 0.9 + pad * 2) * s
        );

        // Specks drifting up the lit edge
        ctx.fillStyle = rgba(P.speck, 1);
        for (const speck of slab.specks) {
          const sy =
            (((speck.y - t * speck.rise) % 1) + 1) % 1;
          if (sy < 0.05 || sy > 0.95) continue;
          const twinkle = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * speck.speed + speck.phase));
          ctx.globalAlpha = alpha * speck.base * twinkle;
          ctx.beginPath();
          ctx.arc(x + speck.x * w, y + sy * h, speck.r * s, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // A record being committed: a bright pulse climbing one spine
      if (!pulse && t > nextPulseAt) {
        const candidates = order.filter((s) => s.u > 0.4 && s.u < 7);
        if (candidates.length) {
          pulse = {
            slab: candidates[Math.floor(rand() * candidates.length)],
            t: 0,
          };
        } else {
          nextPulseAt = t + 0.4;
        }
      }
      if (pulse) {
        const { slab } = pulse;
        pulse.t += dt * 0.7;
        const s = scaleOf(slab.u);
        const w = baseW * s;
        const h = height * 0.9 * s * slab.hMul;
        const x = xOf(slab.u);
        const y = height * (0.96 + slab.yJit) - h;
        const fade = Math.sin(Math.min(pulse.t, 1) * Math.PI);
        for (let k = 0; k < 4; k++) {
          const py = y + h * (1.04 - pulse.t - k * 0.018);
          const grad = ctx.createRadialGradient(
            x + w * 0.05,
            py,
            0,
            x + w * 0.05,
            py,
            (9 - k * 1.6) * s
          );
          grad.addColorStop(0, rgba(P.spine[0], 0.85 * fade));
          grad.addColorStop(1, rgba(P.spine[1], 0));
          ctx.globalAlpha = 1;
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(x + w * 0.05, py, (9 - k * 1.6) * s, 0, Math.PI * 2);
          ctx.fill();
        }
        if (pulse.t >= 1) {
          pulse = null;
          nextPulseAt = t + 1.6 + rand() * 2.4;
        }
      }
      ctx.globalAlpha = 1;
    };

    const step = (now: number) => {
      if (!running) return;
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      for (const slab of slabs) {
        slab.u -= DRIFT * dt;
        if (slab.u < -1.2) slab.u += SLAB_COUNT;
      }
      render(now / 1000, dt);
      raf = requestAnimationFrame(step);
    };

    const start = () => {
      if (running) return;
      running = true;
      last = performance.now();
      raf = requestAnimationFrame(step);
    };
    const stop = () => {
      running = false;
      cancelAnimationFrame(raf);
    };

    const onVisibility = () => {
      if (document.hidden || reduceMotion) stop();
      else start();
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();

    if (!reduceMotion && !document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      stop();
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [palette]);

  return (
    <div
      aria-hidden
      className={cn("pointer-events-none absolute inset-0", className)}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 size-full transition-opacity duration-700"
        style={{ opacity: intensity }}
      />
      {/* Settle the lit edges toward the shadow side of the frame */}
      <div
        className="absolute inset-0"
        style={{
          background: `linear-gradient(to right, transparent 58%, ${rgba(
            PALETTES[palette].field,
            0.9
          )} 97%)`,
        }}
      />
      <div
        className="absolute inset-0 transition-opacity duration-700"
        style={{
          opacity: focus ? 1 : 0,
          background: `radial-gradient(ellipse 62% 60% at 50% 50%, ${rgba(
            PALETTES[palette].field,
            0.6
          )} 0%, ${rgba(PALETTES[palette].field, 0.3)} 48%, ${rgba(
            PALETTES[palette].field,
            0
          )} 100%)`,
        }}
      />
    </div>
  );
}