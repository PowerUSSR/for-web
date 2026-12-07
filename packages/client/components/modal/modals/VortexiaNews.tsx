import { For, Show, createSignal, onMount } from "solid-js";

import type { Client } from "stoat.js";
import { styled } from "styled-system/jsx";

import {
  NEWS_MAX_IMAGES,
  NewsPost,
  canPublishNews,
  checkNewsImages,
  deleteNews,
  fetchNews,
  markNewsFeedSeen,
  newsImageUrl,
  publishNews,
  reactToNews,
} from "@revolt/common/lib/vortexiaNews";
import { useTime } from "@revolt/i18n";
import { renderChangelogMarkdown } from "@revolt/markdown";
import { Column, Dialog, DialogProps, Text } from "@revolt/ui";

import { Modals } from "../types";

/**
 * VortexiaChat: one news post (cover, title, date, text, photos)
 */
export function NewsCard(props: {
  post: NewsPost;
  client?: Client;
  onDelete?: () => void;
}) {
  const dayjs = useTime();
  const [reactions, setReactions] = createSignal(props.post.reactions ?? []);
  const [busy, setBusy] = createSignal(false);

  async function react(emoji: string) {
    if (!props.client || busy()) return;
    setBusy(true);
    // show the change at once, then take the server's numbers
    setReactions((list) =>
      list.map((r) =>
        r.emoji === emoji
          ? { ...r, mine: !r.mine, count: r.count + (r.mine ? -1 : 1) }
          : r,
      ),
    );
    try {
      const post = await reactToNews(props.client, props.post.id, emoji);
      setReactions(post.reactions ?? []);
    } catch {
      setReactions(props.post.reactions ?? []);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <Show when={props.post.cover}>
        <Cover
          src={newsImageUrl(props.post.cover!)}
          alt=""
          onClick={() => window.open(newsImageUrl(props.post.cover!))}
        />
      </Show>
      <CardBody>
        <Author>
          <Logo src="/assets/web/android-chrome-192x192.png" alt="" />
          <span>{props.post.author}</span>
          <span>·</span>
          <span>{dayjs(props.post.published_at).format("LL")}</span>
          <Show when={props.onDelete}>
            <DeleteButton
              type="button"
              title="Удалить"
              onClick={props.onDelete}
            >
              🗑
            </DeleteButton>
          </Show>
        </Author>
        <Title>{props.post.title}</Title>
        <Show when={props.post.markdown_content}>
          <div>{renderChangelogMarkdown(props.post.markdown_content)}</div>
        </Show>
        <Show when={props.post.images.length}>
          <Photos>
            <For each={props.post.images}>
              {(image) => (
                <Photo
                  src={newsImageUrl(image)}
                  alt=""
                  onClick={() => window.open(newsImageUrl(image))}
                />
              )}
            </For>
          </Photos>
        </Show>
        <Show when={props.client && reactions().length}>
          <Reactions>
            <For each={reactions()}>
              {(r) => (
                <ReactionButton
                  type="button"
                  mine={r.mine}
                  onClick={() => react(r.emoji)}
                  title={r.mine ? "Убрать реакцию" : "Поставить реакцию"}
                >
                  <span>{r.emoji}</span>
                  <Show when={r.count}>
                    <span>{r.count}</span>
                  </Show>
                </ReactionButton>
              )}
            </For>
          </Reactions>
        </Show>
      </CardBody>
    </Card>
  );
}

/**
 * VortexiaChat: the feed — all posts + publishing for the admin.
 * Used on the «Обновления VortexiaChat» page and in the dialog.
 */
export function NewsFeed(props: { client: Client }) {
  const [posts, setPosts] = createSignal<NewsPost[]>();
  const [canPublish, setCanPublish] = createSignal(false);
  const [writing, setWriting] = createSignal(false);
  const [problem, setProblem] = createSignal("");

  async function load() {
    try {
      const list = await fetchNews(props.client);
      setPosts(list);
      markNewsFeedSeen(list[0]?.id);
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  onMount(() => {
    void load();
    void canPublishNews(props.client).then(setCanPublish);
  });

  async function remove(post: NewsPost) {
    if (!confirm(`Удалить обновление «${post.title}»? Это нельзя отменить.`))
      return;
    try {
      await deleteNews(props.client, post.id);
      await load();
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  return (
    <Column>
      <Show when={canPublish() && !writing()}>
        <MainButton type="button" onClick={() => setWriting(true)}>
          ✏️ Опубликовать обновление
        </MainButton>
      </Show>
      <Show when={writing()}>
        <PublishForm
          client={props.client}
          onCancel={() => setWriting(false)}
          onDone={async () => {
            setWriting(false);
            await load();
          }}
        />
      </Show>

      <Show when={problem()}>
        <Text class="label">⚠️ {problem()}</Text>
      </Show>

      <Show
        when={posts()}
        fallback={
          <Show when={!problem()}>
            <Text class="label">Загружаю обновления…</Text>
          </Show>
        }
      >
        <Show
          when={posts()!.length}
          fallback={<Text class="label">Обновлений пока нет.</Text>}
        >
          <For each={posts()}>
            {(post) => (
              <NewsCard
                post={post}
                client={props.client}
                onDelete={canPublish() ? () => remove(post) : undefined}
              />
            )}
          </For>
        </Show>
      </Show>
    </Column>
  );
}

/**
 * VortexiaChat: the feed in a dialog
 */
export function VortexiaNewsModal(
  props: DialogProps & Modals & { type: "vortexia_news" },
) {
  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title="📢 Обновления VortexiaChat"
      actions={[{ text: "Закрыть" }]}
    >
      <NewsFeed client={props.client} />
    </Dialog>
  );
}

/**
 * Form for writing a new post (only shown to the admin)
 */
function PublishForm(props: {
  client: Client;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [title, setTitle] = createSignal("");
  const [text, setText] = createSignal("");
  const [cover, setCover] = createSignal<File>();
  const [images, setImages] = createSignal<File[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  let coverInput!: HTMLInputElement;
  let imagesInput!: HTMLInputElement;

  const preview = (file: File) => URL.createObjectURL(file);

  function pickCover(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    try {
      checkNewsImages([file]);
      setCover(file);
      setProblem("");
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  function pickImages(files: FileList | null) {
    const list = [...images(), ...Array.from(files ?? [])];
    try {
      checkNewsImages(list);
      if (list.length > NEWS_MAX_IMAGES)
        throw new Error(`Можно прикрепить не больше ${NEWS_MAX_IMAGES} фото.`);
      setImages(list);
      setProblem("");
    } catch (e) {
      setProblem((e as Error).message);
    }
    imagesInput.value = "";
  }

  async function publish() {
    if (!title().trim()) return void setProblem("Напишите заголовок.");
    if (!text().trim() && !cover() && !images().length)
      return void setProblem("Добавьте текст или картинку.");
    if (!confirm("Опубликовать? Обновление сразу увидят все друзья.")) return;
    setBusy(true);
    setProblem("");
    try {
      await publishNews(props.client, {
        title: title().trim(),
        text: text().trim(),
        cover: cover(),
        images: images(),
      });
      props.onDone();
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormBox>
      <Text class="label">
        Новое обновление (публикуется от имени VortexiaChat)
      </Text>
      <Input
        type="text"
        maxlength={120}
        placeholder="Заголовок, например «Патч 3: антивирус и звуки»"
        value={title()}
        onInput={(e) => setTitle(e.currentTarget.value)}
      />
      <TextArea
        rows={8}
        maxlength={8000}
        placeholder={
          "Текст обновления. Можно оформлять:\n**жирный**, *курсив*, списки:\n- пункт 1\n- пункт 2\nи смайлики 🎉"
        }
        value={text()}
        onInput={(e) => setText(e.currentTarget.value)}
      />

      <input
        ref={coverInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        style={{ display: "none" }}
        onChange={(e) => pickCover(e.currentTarget.files)}
      />
      <input
        ref={imagesInput}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp,image/gif"
        style={{ display: "none" }}
        onChange={(e) => pickImages(e.currentTarget.files)}
      />

      <Row>
        <PickButton type="button" onClick={() => coverInput.click()}>
          🖼 {cover() ? "Заменить обложку" : "Выбрать обложку (баннер)"}
        </PickButton>
        <Show when={cover()}>
          <PickButton type="button" onClick={() => setCover(undefined)}>
            ✕ Убрать обложку
          </PickButton>
        </Show>
      </Row>
      <Show when={cover()}>
        <Cover src={preview(cover()!)} alt="" />
      </Show>

      <Row>
        <PickButton
          type="button"
          disabled={images().length >= NEWS_MAX_IMAGES}
          onClick={() => imagesInput.click()}
        >
          📷 Добавить фото ({images().length} из {NEWS_MAX_IMAGES})
        </PickButton>
      </Row>
      <Show when={images().length}>
        <Photos>
          <For each={images()}>
            {(file, i) => (
              <Thumb>
                <Photo src={preview(file)} alt="" />
                <RemoveThumb
                  type="button"
                  title="Убрать"
                  onClick={() =>
                    setImages(images().filter((_, j) => j !== i()))
                  }
                >
                  ✕
                </RemoveThumb>
              </Thumb>
            )}
          </For>
        </Photos>
      </Show>

      <Show when={problem()}>
        <Text class="label">⚠️ {problem()}</Text>
      </Show>

      <Row>
        <MainButton type="button" disabled={busy()} onClick={publish}>
          {busy() ? "Публикую…" : "📢 Опубликовать"}
        </MainButton>
        <PickButton type="button" disabled={busy()} onClick={props.onCancel}>
          Отмена
        </PickButton>
      </Row>
    </FormBox>
  );
}

const Card = styled("div", {
  base: {
    borderRadius: "16px",
    overflow: "hidden",
    background: "var(--md-sys-color-surface-container-high)",
  },
});

const Cover = styled("img", {
  base: {
    display: "block",
    width: "100%",
    maxHeight: "260px",
    objectFit: "cover",
    borderRadius: "12px",
    cursor: "pointer",
  },
});

const CardBody = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    padding: "14px 16px 16px",
  },
});

const Author = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: "0.8125rem",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const Logo = styled("img", {
  base: { width: "20px", height: "20px", borderRadius: "6px" },
});

const Title = styled("div", {
  base: {
    fontSize: "1.25rem",
    fontWeight: 700,
    color: "var(--md-sys-color-on-surface)",
  },
});

const Photos = styled("div", {
  base: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))",
    gap: "8px",
  },
});

const Photo = styled("img", {
  base: {
    width: "100%",
    aspectRatio: "4 / 3",
    objectFit: "cover",
    borderRadius: "10px",
    cursor: "pointer",
  },
});

const Thumb = styled("div", {
  base: { position: "relative" },
});

const RemoveThumb = styled("button", {
  base: {
    position: "absolute",
    top: "4px",
    right: "4px",
    padding: "2px 8px",
    border: "none",
    borderRadius: "8px",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    cursor: "pointer",
  },
});

const Reactions = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
    marginTop: "4px",
  },
});

const ReactionButton = styled("button", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    padding: "3px 10px",
    borderRadius: "999px",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "15px",
    cursor: "pointer",
    transition: "transform 0.1s",
    "&:active": { transform: "scale(0.92)" },
  },
  variants: {
    mine: {
      true: {
        borderColor: "var(--md-sys-color-primary)",
        background: "var(--md-sys-color-primary-container)",
        color: "var(--md-sys-color-on-primary-container)",
      },
    },
  },
});

const DeleteButton = styled("button", {
  base: {
    marginInlineStart: "auto",
    padding: "2px 8px",
    border: "none",
    borderRadius: "8px",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
    cursor: "pointer",
  },
});

const FormBox = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    padding: "12px",
    borderRadius: "12px",
    background: "var(--md-sys-color-surface-container-high)",
  },
});

const Row = styled("div", {
  base: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" },
});

const MainButton = styled("button", {
  base: {
    padding: "10px 16px",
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

const PickButton = styled("button", {
  base: {
    padding: "8px 14px",
    border: "1px solid var(--md-sys-color-outline)",
    borderRadius: "10px",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
    cursor: "pointer",
    "&:disabled": { opacity: 0.6, cursor: "default" },
    "&:hover:not(:disabled)": { borderColor: "var(--md-sys-color-primary)" },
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

const TextArea = styled("textarea", {
  base: {
    padding: "8px 10px",
    borderRadius: "8px",
    border: "1px solid var(--md-sys-color-outline-variant)",
    background: "var(--md-sys-color-surface-container)",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
    resize: "vertical",
  },
});
