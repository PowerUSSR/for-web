import type { Client } from "stoat.js";

import { fetchLatestNews } from "@revolt/common/lib/vortexiaNews";
import type { NewsPost } from "@revolt/common/lib/vortexiaNews";
import { Column, Dialog, DialogProps } from "@revolt/ui";
import type { DialogAction } from "@revolt/ui/components/design/Dialog";

import { useModals } from "..";
import { Modals } from "../types";
import { NewsCard } from "./VortexiaNews";

// VortexiaChat: «What's new» shows our own updates (from our server)
// instead of Stoat's English changelog from changelog.stoat.chat.
export type ChangelogResponse = NewsPost;

export interface StoatChangelogResponse {
  id: string;
  title: string;
  markdown_content: string;
  ios_version?: string;
  android_version?: string;
  web_version?: string;
  published_at: string;
  created_at?: string;
  updated_at?: string;
}

const CHANGELOG_ENDPOINT = "https://changelog.stoat.chat/v1/changelogs/latest";

export async function fetchLatestChangelog(
  client: Client,
): Promise<ChangelogResponse | null> {
  return fetchLatestNews(client);
}

export async function fetchStoatChangelog(): Promise<StoatChangelogResponse | null> {
  try {
    const response = await fetch(CHANGELOG_ENDPOINT, {
      headers: { Accept: "application/json" },
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as Partial<StoatChangelogResponse>;

    if (
      typeof data?.id !== "string" ||
      typeof data?.title !== "string" ||
      typeof data?.markdown_content !== "string" ||
      typeof data?.published_at !== "string"
    ) {
      return null;
    }

    return data as StoatChangelogResponse;
  } catch {
    return null;
  }
}

export function ChangelogModal(
  props: DialogProps & Modals & { type: "changelog" },
) {
  const { openModal } = useModals();
  const actions: DialogAction[] = [
    {
      text: "Все обновления",
      onClick: () => {
        openModal({ type: "vortexia_news", client: props.client });
      },
    },
    { text: "Закрыть" },
  ];

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title="📢 Новое в VortexiaChat"
      actions={actions}
    >
      <Column>
        <NewsCard post={props.changelog} />
      </Column>
    </Dialog>
  );
}
