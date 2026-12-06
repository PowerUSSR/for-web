import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { NewsFeed } from "@revolt/modal/modals/VortexiaNews";
import { Header, main } from "@revolt/ui";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { HeaderIcon } from "./common/CommonHeader";

/**
 * VortexiaChat: «Обновления VortexiaChat» page (opened from the icon under
 * the home button). Everybody reads, only the administrator publishes.
 */
export function NewsPage() {
  const client = useClient();

  return (
    <Base>
      <Header placement="primary">
        <HeaderIcon>
          <Symbol>campaign</Symbol>
        </HeaderIcon>
        Обновления VortexiaChat
      </Header>
      <div use:scrollable={{ class: content() }}>
        <Feed>
          <NewsFeed client={client()} />
        </Feed>
      </div>
    </Base>
  );
}

const Base = styled("div", {
  base: {
    width: "100%",
    display: "flex",
    flexDirection: "column",
    color: "var(--md-sys-color-on-surface)",
  },
});

const content = cva({
  base: {
    ...main.raw(),
    padding: "24px 16px 48px",
    alignItems: "center",
  },
});

const Feed = styled("div", {
  base: {
    width: "100%",
    maxWidth: "760px",
  },
});
