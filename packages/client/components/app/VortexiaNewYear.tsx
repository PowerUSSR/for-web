import { For, Show, onCleanup, onMount } from "solid-js";

import { useState } from "@revolt/state";

/**
 * VortexiaChat: New Year decorations — light snowfall and a garland on top.
 * On by default during the season (1 December – 14 January), switched off in
 * Settings → Appearance → «Новогоднее оформление». Turns itself off after
 * 14 January, so no update is needed to remove it.
 */
export function isNewYearSeason(date = new Date()) {
  const month = date.getMonth();
  const day = date.getDate();
  return month === 11 || (month === 0 && day <= 14);
}

export function NewYearEffects() {
  const state = useState();
  const enabled = () =>
    state.settings.getValue("appearance:seasonal") !== false &&
    isNewYearSeason();

  return (
    <Show when={enabled()}>
      <style>{GARLAND_CSS}</style>
      <div class="vx-garland" aria-hidden="true">
        <For each={Array.from({ length: 48 })}>
          {(_, i) => (
            <span
              class="vx-bulb"
              style={{
                background: BULB_COLOURS[i() % BULB_COLOURS.length],
                "animation-delay": `${(i() % 6) * 0.35}s`,
              }}
            />
          )}
        </For>
      </div>
      <Snow />
    </Show>
  );
}

const BULB_COLOURS = ["#ff5a5f", "#ffd447", "#5dcaa5", "#5aa9ff", "#ff8fd6"];

const GARLAND_CSS = `
.vx-garland{position:fixed;top:0;left:0;right:0;height:14px;z-index:50;pointer-events:none;
  display:flex;justify-content:space-between;padding:0 8px;
  background:linear-gradient(to bottom,rgba(30,60,40,.55) 0 2px,transparent 2px)}
.vx-bulb{width:7px;height:10px;margin-top:2px;border-radius:50% 50% 50% 50%/40% 40% 60% 60%;
  opacity:.85;animation:vx-twinkle 2.1s ease-in-out infinite}
@keyframes vx-twinkle{0%,100%{opacity:.35;filter:none}50%{opacity:1;filter:drop-shadow(0 0 4px currentColor)}}
@media (prefers-reduced-motion: reduce){.vx-bulb{animation:none;opacity:.8}}
`;

/**
 * Light snowfall on a canvas: ~30 frames per second, pauses when the window
 * is hidden, nothing at all when the system asks for reduced motion.
 */
function Snow() {
  let canvas!: HTMLCanvasElement;

  onMount(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    type Flake = { x: number; y: number; r: number; v: number; p: number };
    let flakes: Flake[] = [];
    let width = 0;
    let height = 0;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.round(Math.min(70, (width * height) / 26000));
      flakes = Array.from({ length: count }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        r: 1 + Math.random() * 2.2,
        v: 0.25 + Math.random() * 0.6,
        p: Math.random() * Math.PI * 2,
      }));
    };
    resize();
    window.addEventListener("resize", resize);

    let frame = 0;
    let last = 0;
    const draw = (time: number) => {
      frame = requestAnimationFrame(draw);
      if (document.hidden || time - last < 33) return;
      const dt = Math.min((time - last) / 16.7, 3);
      last = time;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "rgba(170, 205, 230, 0.75)";
      ctx.beginPath();
      for (const f of flakes) {
        f.y += f.v * dt;
        f.p += 0.01 * dt;
        f.x += Math.sin(f.p) * 0.3 * dt;
        if (f.y > height + 4) {
          f.y = -4;
          f.x = Math.random() * width;
        }
        ctx.moveTo(f.x + f.r, f.y);
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      }
      ctx.fill();
    };
    frame = requestAnimationFrame(draw);

    onCleanup(() => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
    });
  });

  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      style={{
        position: "fixed",
        inset: "0",
        width: "100vw",
        height: "100vh",
        "pointer-events": "none",
        "z-index": "49",
      }}
    />
  );
}
