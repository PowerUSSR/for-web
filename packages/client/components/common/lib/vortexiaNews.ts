import { createSignal } from "solid-js";

import type { Client } from "stoat.js";

import env from "./env";

/**
 * VortexiaChat news («Обновления VortexiaChat»): talks to the news part of
 * our extras service on the server (https://<chat>/news). Everybody who is
 * logged in can read; only the administrator can publish or delete (the
 * server checks this itself, the client only hides the buttons).
 */

export const NEWS_MAX_IMAGES = 6;
export const NEWS_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface NewsPost {
  id: string;
  title: string;
  markdown_content: string;
  published_at: string;
  cover: string | null;
  images: string[];
  author: string;
  reactions?: NewsReaction[];
}

export interface NewsReaction {
  emoji: string;
  count: number;
  mine: boolean;
}

function origin() {
  return new URL(env.DEFAULT_API_URL, location.href).origin;
}

/**
 * Full address of a news picture
 */
export function newsImageUrl(path: string) {
  return origin() + path;
}

async function call<T>(
  client: Client,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const [header, value] = client.authenticationHeader;
  const response = await fetch(origin() + "/news" + path, {
    ...init,
    headers: { ...(init.headers ?? {}), [header]: value },
  });
  let body: { error?: string } & T;
  try {
    body = await response.json();
  } catch {
    throw new Error(
      response.status === 413
        ? "Картинки слишком большие (каждая до 8 МБ)."
        : "Обновления сейчас недоступны. Попробуйте позже.",
    );
  }
  if (!response.ok) throw new Error(body.error ?? "Ошибка обновлений.");
  return body;
}

// ---- unread dot on the «Обновления» icon in the left bar ----

const SEEN_KEY = "vortexia:news-feed-seen";

function readSeen() {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

const [latestNewsId, setLatestNewsId] = createSignal<string | null>(null);
const [feedSeenId, setFeedSeenId] = createSignal<string | null>(readSeen());

/**
 * Is there a post the user has not seen in the feed yet?
 */
export const hasUnreadNews = () =>
  !!latestNewsId() && latestNewsId() !== feedSeenId();

/**
 * Called when the feed is opened: the newest post counts as seen
 */
export function markNewsFeedSeen(id: string | undefined) {
  if (!id) return;
  setLatestNewsId((current) => current ?? id);
  setFeedSeenId(id);
  try {
    localStorage.setItem(SEEN_KEY, id);
  } catch {
    // storage may be unavailable, the dot just comes back next time
  }
}

export async function fetchLatestNews(
  client: Client,
): Promise<NewsPost | null> {
  try {
    const post = await call<NewsPost>(client, "/latest");
    setLatestNewsId(post.id);
    return post;
  } catch {
    return null;
  }
}

export async function fetchNews(client: Client): Promise<NewsPost[]> {
  return (await call<{ posts: NewsPost[] }>(client, "/posts")).posts;
}

export async function canPublishNews(client: Client): Promise<boolean> {
  try {
    return (await call<{ can_publish: boolean }>(client, "/me")).can_publish;
  } catch {
    return false;
  }
}

/**
 * Check pictures before uploading
 */
export function checkNewsImages(files: File[]) {
  for (const file of files) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      throw new Error(
        `«${file.name}» — не картинка. Подойдут JPG, PNG, WebP, GIF.`,
      );
    }
    if (file.size > NEWS_MAX_IMAGE_BYTES) {
      throw new Error(`«${file.name}» весит больше 8 МБ.`);
    }
  }
}

export async function publishNews(
  client: Client,
  data: { title: string; text: string; cover?: File; images: File[] },
) {
  const form = new FormData();
  form.set("title", data.title);
  form.set("text", data.text);
  if (data.cover) form.append("cover", data.cover, data.cover.name);
  for (const image of data.images) form.append("images", image, image.name);
  return call<NewsPost>(client, "/posts", { method: "POST", body: form });
}

/**
 * Put or remove my reaction; returns the updated post
 */
export function reactToNews(client: Client, id: string, emoji: string) {
  return call<NewsPost>(client, `/posts/${id}/react`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emoji }),
  });
}

export function deleteNews(client: Client, id: string) {
  return call<{ deleted: string }>(client, `/posts/${id}`, {
    method: "DELETE",
  });
}
