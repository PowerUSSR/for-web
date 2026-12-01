import { For, Show, createSignal, onMount } from "solid-js";

import { styled } from "styled-system/jsx";

import {
  Sound,
  SoundboardList,
  deleteSound,
  listSounds,
  soundUrl,
  uploadSound,
} from "@revolt/common/lib/vortexiaSoundboard";
import { Column, Dialog, DialogProps, Text } from "@revolt/ui";

import { Modals } from "../types";

const COOLDOWN_MS = 1500;

/**
 * VortexiaChat: soundboard window for a voice call
 */
export function VortexiaSoundboardModal(
  props: DialogProps & Modals & { type: "vortexia_soundboard" },
) {
  const [data, setData] = createSignal<SoundboardList>();
  const [problem, setProblem] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [cooldown, setCooldown] = createSignal(false);
  const [name, setName] = createSignal("");
  const [fileName, setFileName] = createSignal("");
  let fileInput!: HTMLInputElement;

  async function load() {
    try {
      setData(await listSounds(props.client, props.server.id));
    } catch (e) {
      setProblem((e as Error).message);
    }
  }
  onMount(load);

  async function play(sound: Sound) {
    if (cooldown()) return;
    setProblem("");
    setCooldown(true);
    setTimeout(() => setCooldown(false), COOLDOWN_MS);
    try {
      await props.play(soundUrl(sound));
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  async function add() {
    const file = fileInput.files?.[0];
    if (!name().trim()) return void setProblem("Напишите название звука.");
    if (!file)
      return void setProblem("Выберите звуковой файл (до 5 секунд, до 1 МБ).");
    setBusy(true);
    setProblem("");
    try {
      await uploadSound(props.client, props.server.id, name().trim(), file);
      setName("");
      fileInput.value = "";
      setFileName("");
      await load();
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(sound: Sound) {
    if (!confirm(`Удалить звук «${sound.name}»?`)) return;
    try {
      await deleteSound(props.client, props.server.id, sound.id);
      await load();
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  const limits = () => data()?.limits;

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title="🔊 Звуковая панель"
      actions={[{ text: "Закрыть" }]}
    >
      <Column>
        <Show
          when={data()}
          fallback={<Text class="label">{problem() || "Загружаю звуки…"}</Text>}
        >
          <Show
            when={data()!.sounds.length}
            fallback={
              <Text class="label">
                {data()!.is_owner
                  ? "Звуков пока нет — добавьте первый ниже."
                  : "Звуков пока нет. Добавлять их может создатель группы."}
              </Text>
            }
          >
            <Grid>
              <For each={data()!.sounds}>
                {(sound) => (
                  <Tile>
                    <PlayButton
                      type="button"
                      disabled={cooldown()}
                      onClick={() => play(sound)}
                      title={`${sound.name} · ${sound.duration.toFixed(1)} с`}
                    >
                      ▶ {sound.name}
                    </PlayButton>
                    <Show when={data()!.is_owner}>
                      <DeleteButton
                        type="button"
                        title="Удалить"
                        onClick={() => remove(sound)}
                      >
                        ✕
                      </DeleteButton>
                    </Show>
                  </Tile>
                )}
              </For>
            </Grid>
          </Show>

          <Text class="label">
            Звук слышат все в голосовом канале. Микрофон должен быть включён.
          </Text>

          <Show when={data()!.is_owner}>
            <AddBox>
              <Text class="label">
                Добавить звук (до 5 секунд, файл до 1 МБ). В этой группе:{" "}
                {limits()!.server_used} из {limits()!.server_max}. Свободно на
                всём чате: {limits()!.total_max - limits()!.total_used} из{" "}
                {limits()!.total_max}.
              </Text>
              <Input
                type="text"
                maxlength={32}
                placeholder="Название, например «Бум»"
                value={name()}
                onInput={(e) => setName(e.currentTarget.value)}
              />
              <input
                ref={fileInput}
                type="file"
                accept="audio/*,.mp3,.ogg,.wav,.m4a"
                style={{ display: "none" }}
                onChange={(e) =>
                  setFileName(e.currentTarget.files?.[0]?.name ?? "")
                }
              />
              <FileRow>
                <PickButton type="button" onClick={() => fileInput.click()}>
                  📁 Выбрать файл
                </PickButton>
                <Text class="label">{fileName() || "Файл не выбран"}</Text>
              </FileRow>
              <PlayButton type="button" disabled={busy()} onClick={add}>
                {busy() ? "Загружаю…" : "➕ Добавить"}
              </PlayButton>
            </AddBox>
          </Show>

          <Show when={problem()}>
            <Text class="label">⚠️ {problem()}</Text>
          </Show>
        </Show>
      </Column>
    </Dialog>
  );
}

const Grid = styled("div", {
  base: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
    gap: "8px",
  },
});

const Tile = styled("div", {
  base: { display: "flex", gap: "4px" },
});

const PlayButton = styled("button", {
  base: {
    flexGrow: 1,
    padding: "10px",
    border: "none",
    borderRadius: "10px",
    background: "var(--md-sys-color-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
    font: "inherit",
    cursor: "pointer",
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    "&:disabled": { opacity: 0.6, cursor: "default" },
    "&:hover:not(:disabled)": { filter: "brightness(1.1)" },
  },
});

const DeleteButton = styled("button", {
  base: {
    padding: "0 10px",
    border: "none",
    borderRadius: "10px",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    cursor: "pointer",
  },
});

const AddBox = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    padding: "12px",
    borderRadius: "12px",
    background: "var(--md-sys-color-surface-container-high)",
  },
});

const FileRow = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    flexWrap: "wrap",
  },
});

const PickButton = styled("button", {
  base: {
    padding: "8px 14px",
    border: "1px solid var(--md-sys-color-outline)",
    borderRadius: "10px",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
    cursor: "pointer",
    "&:hover": { borderColor: "var(--md-sys-color-primary)" },
  },
});

const Input = styled("input", {
  base: {
    padding: "8px 10px",
    borderRadius: "8px",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
  },
});
