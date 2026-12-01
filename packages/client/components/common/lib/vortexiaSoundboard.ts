import type { Client } from "stoat.js";

import env from "./env";

/**
 * VortexiaChat soundboard: talks to our small soundboard service on the
 * server (https://<chat>/soundboard). Only the server owner can add sounds;
 * everyone can play them.
 */

export const SOUND_MAX_SECONDS = 5;
export const SOUND_MAX_BYTES = 1024 * 1024;

export interface Sound {
  id: string;
  name: string;
  duration: number;
  url: string;
}

export interface SoundboardLimits {
  server_used: number;
  server_max: number;
  total_used: number;
  total_max: number;
}

export interface SoundboardList {
  sounds: Sound[];
  limits: SoundboardLimits;
  is_owner: boolean;
}

function base() {
  return new URL(env.DEFAULT_API_URL, location.href).origin + "/soundboard";
}

export function soundUrl(sound: Sound) {
  return `${base()}/${sound.url}`;
}

async function call<T>(
  client: Client,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const [header, value] = client.authenticationHeader;
  const response = await fetch(base() + path, {
    ...init,
    headers: { ...(init.headers ?? {}), [header]: value },
  });
  let body: { error?: string } & T;
  try {
    body = await response.json();
  } catch {
    throw new Error(
      response.status === 413
        ? "Файл больше 1 МБ."
        : "Звуковая панель недоступна. Попробуйте позже.",
    );
  }
  if (!response.ok) throw new Error(body.error ?? "Ошибка звуковой панели.");
  return body;
}

export function listSounds(client: Client, serverId: string) {
  return call<SoundboardList>(client, `/servers/${serverId}/sounds`);
}

export function deleteSound(client: Client, serverId: string, soundId: string) {
  return call<{ limits: SoundboardLimits }>(
    client,
    `/servers/${serverId}/sounds/${soundId}`,
    { method: "DELETE" },
  );
}

/**
 * Check the file before uploading: size and length
 */
export async function checkSoundFile(file: File) {
  if (file.size > SOUND_MAX_BYTES) {
    throw new Error(
      `Файл весит ${(file.size / 1024 / 1024).toFixed(1)} МБ, а можно не больше 1 МБ.`,
    );
  }
  const context = new AudioContext();
  try {
    const audio = await context.decodeAudioData(await file.arrayBuffer());
    if (audio.duration > SOUND_MAX_SECONDS + 0.05) {
      throw new Error(
        `Звук длится ${audio.duration.toFixed(1)} с, а можно не больше ${SOUND_MAX_SECONDS} секунд.`,
      );
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Звук длится")) throw e;
    throw new Error(
      "Не получилось прочитать звук. Подойдут mp3, ogg, wav, m4a.",
    );
  } finally {
    void context.close();
  }
}

export async function uploadSound(
  client: Client,
  serverId: string,
  name: string,
  file: File,
) {
  await checkSoundFile(file);
  const form = new FormData();
  form.append("name", name);
  form.append("file", file);
  return call<{ sound: Sound; limits: SoundboardLimits }>(
    client,
    `/servers/${serverId}/sounds`,
    { method: "POST", body: form },
  );
}
