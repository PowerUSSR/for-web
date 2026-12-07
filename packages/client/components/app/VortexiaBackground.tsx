import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";

import { Button, Column, Row, Slider, Text } from "@revolt/ui";

/**
 * VortexiaChat: personal background picture (Windows app only).
 *
 * The picture lives only on the user's computer: the Windows app keeps it in
 * its own folder and hands the bytes to this page. Nothing is uploaded.
 *
 * How it looks: the picture becomes the background of #root and the theme's
 * surface colours inside #root get transparency, so the picture shows through
 * panels. Menus and dialogs (#floating) stay solid.
 *
 * Auto contrast: the brighter/darker the picture is compared to the theme,
 * the less transparency is allowed, so text always stays readable.
 */

type Picture = { data: Uint8Array; mime: string };

const STORAGE_KEY = "vortexia:bg-transparency";
/** Upper limit of the slider: panels never go fully see-through */
export const MAX_TRANSPARENCY = 0.85;
/** How far (0..1) the panel colour may drift from the theme colour */
const CONTRAST_BUDGET = 0.45;

function nativeBackground() {
  return window.native?.background;
}

/**
 * Whether this client can show an own background
 */
export const hasBackgroundSupport = () => !!nativeBackground();

const [pictureUrl, setPictureUrl] = createSignal<string>();
const [pictureLuminance, setPictureLuminance] = createSignal(0);
const [transparency, setTransparencySignal] = createSignal(readTransparency());

function readTransparency() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    const value = Number(saved);
    if (saved !== null && Number.isFinite(value))
      return Math.min(Math.max(value, 0), MAX_TRANSPARENCY);
  } catch {
    // storage unavailable
  }
  return 0.5;
}

function setTransparency(value: number) {
  const clamped = Math.min(Math.max(value, 0), MAX_TRANSPARENCY);
  setTransparencySignal(clamped);
  try {
    localStorage.setItem(STORAGE_KEY, String(clamped));
  } catch {
    // storage unavailable
  }
}

/** Average brightness (0 dark … 1 bright) of a picture */
function measureLuminance(url: string): Promise<number> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      const size = 24;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const context = canvas.getContext("2d");
      if (!context) return resolve(0.5);
      context.drawImage(image, 0, 0, size, size);
      const pixels = context.getImageData(0, 0, size, size).data;
      let sum = 0;
      for (let i = 0; i < pixels.length; i += 4)
        sum +=
          (0.2126 * pixels[i] +
            0.7152 * pixels[i + 1] +
            0.0722 * pixels[i + 2]) /
          255;
      resolve(sum / (pixels.length / 4));
    };
    image.onerror = () => resolve(0.5);
    image.src = url;
  });
}

async function showPicture(picture: Picture | null) {
  const old = pictureUrl();
  if (!picture) {
    setPictureUrl(undefined);
  } else {
    const url = URL.createObjectURL(
      new Blob([picture.data as BlobPart], { type: picture.mime }),
    );
    setPictureLuminance(await measureLuminance(url));
    setPictureUrl(url);
  }
  if (old) URL.revokeObjectURL(old);
}

/** "#rrggbb" / "#rgb" / "rgb(r, g, b)" → [r, g, b] */
function parseColour(value: string): [number, number, number] | null {
  const text = value.trim();
  let match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(text);
  if (match) {
    const n = parseInt(match[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  match = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(text);
  if (match)
    return [
      parseInt(match[1] + match[1], 16),
      parseInt(match[2] + match[2], 16),
      parseInt(match[3] + match[3], 16),
    ];
  match = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(text);
  if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
  return null;
}

const luminanceOf = ([r, g, b]: [number, number, number]) =>
  (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/** Theme surface colours that get transparency */
const isSurfaceVariable = (name: string) =>
  name === "--md-sys-color-background" ||
  (name.startsWith("--md-sys-color-surface") &&
    name !== "--md-sys-color-surface-tint" &&
    name !== "--md-sys-color-surface-variant");

/**
 * Highest transparency that still keeps text readable on this picture
 */
export function allowedTransparency() {
  const surface = parseColour(
    document.body.style.getPropertyValue("--md-sys-color-surface"),
  );
  const themeLuminance = surface ? luminanceOf(surface) : 0.1;
  const difference = Math.max(
    0.01,
    Math.abs(pictureLuminance() - themeLuminance),
  );
  return Math.min(MAX_TRANSPARENCY, CONTRAST_BUDGET / difference);
}

let applied: string[] = [];

function apply() {
  const root = document.getElementById("root");
  if (!root) return;

  for (const name of applied) root.style.removeProperty(name);
  applied = [];

  const url = pictureUrl();
  if (!url) {
    root.style.removeProperty("background");
    return;
  }

  root.style.setProperty(
    "background",
    `url("${url}") center / cover no-repeat, #191919`,
  );

  const alpha = 1 - Math.min(transparency(), allowedTransparency());
  const body = document.body.style;
  for (let i = 0; i < body.length; i++) {
    const name = body.item(i);
    if (!isSurfaceVariable(name)) continue;
    const colour = parseColour(body.getPropertyValue(name));
    if (!colour) continue;
    root.style.setProperty(
      name,
      `rgba(${colour[0]}, ${colour[1]}, ${colour[2]}, ${alpha.toFixed(3)})`,
    );
    applied.push(name);
  }
}

/**
 * Mounted once in the app: loads the saved picture and keeps it applied
 */
export function VortexiaBackgroundLayer() {
  onMount(() => {
    const native = nativeBackground();
    if (!native) return;
    native
      .get()
      .then(showPicture)
      .catch(() => void 0);

    // theme colours are written to <body>; follow every change
    const observer = new MutationObserver(() => apply());
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["style"],
    });
    onCleanup(() => observer.disconnect());
  });

  createEffect(() => {
    pictureUrl();
    pictureLuminance();
    transparency();
    apply();
  });

  return null;
}

/**
 * Settings block for «Внешний вид» (shown only in the Windows app)
 */
export function BackgroundSettings() {
  const [problem, setProblem] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  async function choose() {
    const native = nativeBackground();
    if (!native || busy()) return;
    setBusy(true);
    setProblem("");
    try {
      const result = await native.pick();
      if (result && "error" in result) setProblem(result.error);
      else if (result) await showPicture(result);
    } catch {
      setProblem("Не удалось открыть картинку.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    const native = nativeBackground();
    if (!native) return;
    await native.clear().catch(() => void 0);
    await showPicture(null);
  }

  const percent = (value: number) => Math.round(value * 100);

  return (
    <Show when={hasBackgroundSupport()}>
      <Column>
        <Text class="title" size="small">
          Свой фон
        </Text>
        <Text class="label">
          Картинка хранится только на этом компьютере и никуда не отправляется.
          Видна только вам.
        </Text>
        <Row>
          <Button onPress={choose} isDisabled={busy()}>
            {pictureUrl() ? "Сменить картинку…" : "Выбрать картинку…"}
          </Button>
          <Show when={pictureUrl()}>
            <Button variant="text" onPress={remove}>
              Убрать фон
            </Button>
          </Show>
        </Row>
        <Show when={problem()}>
          <Text class="label">❌ {problem()}</Text>
        </Show>
        <Show when={pictureUrl()}>
          <Text class="label">
            Прозрачность панелей: {percent(transparency())}%
          </Text>
          <Slider
            min={0}
            max={percent(MAX_TRANSPARENCY)}
            value={percent(transparency())}
            labelFormatter={(value) => `${value}%`}
            onInput={(event) =>
              setTransparency(Number(event.currentTarget.value) / 100)
            }
          />
          <Show when={transparency() > allowedTransparency() + 0.005}>
            <Text class="label">
              Для этой картинки больше {percent(allowedTransparency())}% не
              ставим, иначе текст будет плохо читаться.
            </Text>
          </Show>
        </Show>
      </Column>
    </Show>
  );
}
