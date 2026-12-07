import { For, Show, createSignal } from "solid-js";

import type { Client } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useInstance } from "@revolt/instance";
import { Column, Dialog, DialogProps, Text } from "@revolt/ui";

import { Modals } from "../types";

/**
 * VortexiaChat: feedback goes privately to the administrator (PowerUSSR)
 * as a direct message from the person who wrote it.
 */
export const VORTEXIA_ADMIN_ID = "01M8H7YSDT62WCWJTA8DFZEW03";

const KINDS = [
  { id: "idea", label: "💡 Идея", title: "Предложение" },
  { id: "bug", label: "🐞 Ошибка", title: "Ошибка" },
  { id: "other", label: "💬 Другое", title: "Отзыв" },
] as const;

type Kind = (typeof KINDS)[number]["id"];

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

/**
 * The form itself (used on the settings page and in the dialog)
 */
export function FeedbackForm(props: { client: Client; onSent?: () => void }) {
  const instance = useInstance();
  const [kind, setKind] = createSignal<Kind>("idea");
  const [text, setText] = createSignal("");
  const [screenshot, setScreenshot] = createSignal<File>();
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [sent, setSent] = createSignal(false);
  let fileInput!: HTMLInputElement;

  const isAdmin = () => props.client.user?.id === VORTEXIA_ADMIN_ID;

  function pick(files: FileList | null) {
    const file = files?.[0];
    fileInput.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/"))
      return void setProblem("Прикрепить можно только картинку (скриншот).");
    if (file.size > MAX_SCREENSHOT_BYTES)
      return void setProblem("Скриншот больше 8 МБ.");
    setProblem("");
    setScreenshot(file);
  }

  async function upload(file: File): Promise<string> {
    const [header, value] = props.client.authenticationHeader;
    const form = new FormData();
    form.append("file", file, file.name);
    const response = await fetch(`${instance.mediaUrl}/attachments`, {
      method: "POST",
      headers: { [header]: value },
      body: form,
    });
    const body = (await response.json().catch(() => ({}))) as {
      id?: string;
      type?: string;
      reason?: string;
    };
    if (!response.ok || !body.id) {
      throw new Error(
        body.type === "VortexiaBlocked" && body.reason
          ? `Скриншот не отправлен: ${body.reason}.`
          : "Не удалось загрузить скриншот.",
      );
    }
    return body.id;
  }

  async function send() {
    if (text().trim().length < 3)
      return void setProblem("Напишите хотя бы пару слов.");
    setBusy(true);
    setProblem("");
    try {
      const title = KINDS.find((k) => k.id === kind())!.title;
      const attachments = screenshot() ? [await upload(screenshot()!)] : [];
      // to the admin's DMs; the admin himself gets it in his saved notes (for testing)
      const target = isAdmin()
        ? props.client.user!
        : await props.client.users.fetch(VORTEXIA_ADMIN_ID);
      const channel = await target.openDM();
      await channel.sendMessage({
        content: `📨 **Обратная связь · ${title}**\n\n${text().trim()}`,
        attachments: attachments.length ? attachments : undefined,
      });
      setSent(true);
      setText("");
      setScreenshot(undefined);
      props.onSent?.();
    } catch (e) {
      setProblem(
        (e as Error).message?.startsWith("Скриншот") ||
          (e as Error).message?.startsWith("Не удалось")
          ? (e as Error).message
          : "Не получилось отправить. Попробуйте ещё раз или напишите администратору в личку.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Column>
      <Show
        when={!sent()}
        fallback={
          <Column>
            <Text>
              ✅ Спасибо! Сообщение отправлено администратору в личные
              сообщения.
            </Text>
            <Button type="button" onClick={() => setSent(false)}>
              Написать ещё
            </Button>
          </Column>
        }
      >
        <Text class="label">
          Сообщение придёт лично администратору VortexiaChat — другие его не
          увидят.
        </Text>
        <Row>
          <For each={KINDS}>
            {(k) => (
              <Chip
                type="button"
                data-active={kind() === k.id ? "" : undefined}
                onClick={() => setKind(k.id)}
              >
                {k.label}
              </Chip>
            )}
          </For>
        </Row>
        <TextArea
          rows={6}
          maxlength={2000}
          placeholder={
            kind() === "bug"
              ? "Что случилось? Что вы делали перед этим? Программа или сайт?"
              : kind() === "idea"
                ? "Какую функцию вы бы хотели в VortexiaChat?"
                : "Ваш отзыв…"
          }
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          style={{ display: "none" }}
          onChange={(e) => pick(e.currentTarget.files)}
        />
        <Row>
          <Chip type="button" onClick={() => fileInput.click()}>
            📷 {screenshot() ? "Заменить скриншот" : "Прикрепить скриншот"}
          </Chip>
          <Show when={screenshot()}>
            <Text class="label">{screenshot()!.name}</Text>
            <Chip type="button" onClick={() => setScreenshot(undefined)}>
              ✕
            </Chip>
          </Show>
        </Row>
        <Show when={problem()}>
          <Text class="label">⚠️ {problem()}</Text>
        </Show>
        <Show when={isAdmin()}>
          <Text class="label">
            Вы администратор — для проверки ваш отзыв придёт в «Заметки».
          </Text>
        </Show>
        <Button type="button" disabled={busy()} onClick={send}>
          {busy() ? "Отправляю…" : "📨 Отправить"}
        </Button>
      </Show>
    </Column>
  );
}

/**
 * The form in a dialog (from the home page)
 */
export function VortexiaFeedbackModal(
  props: DialogProps & Modals & { type: "vortexia_feedback" },
) {
  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title="📨 Обратная связь"
      actions={[{ text: "Закрыть" }]}
    >
      <FeedbackForm client={props.client} />
    </Dialog>
  );
}

const Row = styled("div", {
  base: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" },
});

const Chip = styled("button", {
  base: {
    padding: "8px 14px",
    border: "1px solid var(--md-sys-color-outline)",
    borderRadius: "999px",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
    cursor: "pointer",
    "&[data-active]": {
      background: "var(--md-sys-color-primary)",
      color: "var(--md-sys-color-on-primary)",
      borderColor: "var(--md-sys-color-primary)",
    },
  },
});

const Button = styled("button", {
  base: {
    alignSelf: "flex-start",
    padding: "10px 18px",
    border: "none",
    borderRadius: "10px",
    background: "var(--md-sys-color-primary)",
    color: "var(--md-sys-color-on-primary)",
    font: "inherit",
    fontWeight: 600,
    cursor: "pointer",
    "&:disabled": { opacity: 0.6, cursor: "default" },
  },
});

const TextArea = styled("textarea", {
  base: {
    padding: "10px 12px",
    borderRadius: "10px",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
    resize: "vertical",
  },
});
