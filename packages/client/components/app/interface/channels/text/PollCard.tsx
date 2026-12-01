import { For, createMemo } from "solid-js";

import { Message } from "stoat.js";
import { styled } from "styled-system/jsx";

import { Poll } from "@revolt/common/lib/vortexiaPoll";

/**
 * VortexiaChat: a poll message drawn as a card with vote buttons and bars.
 * One vote per person: choosing an option removes your other votes.
 */
export function PollCard(props: {
  message: Message;
  poll: Poll;
  userId: string;
}) {
  const counts = createMemo(() =>
    props.poll.options.map(
      (option) => props.message.reactions.get(option.emoji)?.size ?? 0,
    ),
  );
  const total = createMemo(() => counts().reduce((a, b) => a + b, 0));
  const mine = (emoji: string) =>
    !!props.message.reactions.get(emoji)?.has(props.userId);

  async function vote(emoji: string) {
    if (mine(emoji)) {
      await props.message.unreact(emoji);
      return;
    }
    for (const option of props.poll.options) {
      if (option.emoji !== emoji && mine(option.emoji)) {
        await props.message.unreact(option.emoji);
      }
    }
    await props.message.react(emoji);
  }

  return (
    <Card>
      <Question>📊 {props.poll.question}</Question>
      <For each={props.poll.options}>
        {(option, i) => {
          const percent = () =>
            total() ? Math.round((counts()[i()] / total()) * 100) : 0;
          return (
            <Option
              type="button"
              data-mine={mine(option.emoji) ? "true" : undefined}
              onClick={() => vote(option.emoji)}
            >
              <Bar style={{ width: `${percent()}%` }} />
              <OptionText>
                {option.emoji} {option.text}
              </OptionText>
              <Count>
                {counts()[i()]} · {percent()}%
              </Count>
            </Option>
          );
        }}
      </For>
      <Footer>
        Голосов: {total()} · нажмите на вариант, чтобы проголосовать или
        отменить голос
      </Footer>
    </Card>
  );
}

const Card = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    maxWidth: "460px",
    padding: "12px",
    marginBlock: "4px",
    borderRadius: "12px",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
  },
});

const Question = styled("div", {
  base: { fontWeight: 600, marginBottom: "4px", wordBreak: "break-word" },
});

const Option = styled("button", {
  base: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    padding: "8px 10px",
    border: "1px solid var(--md-sys-color-outline-variant)",
    borderRadius: "8px",
    background: "var(--md-sys-color-surface-container)",
    color: "inherit",
    font: "inherit",
    textAlign: "start",
    cursor: "pointer",
    overflow: "hidden",
    "&[data-mine]": {
      borderColor: "var(--md-sys-color-primary)",
      fontWeight: 600,
    },
    "&:hover": { borderColor: "var(--md-sys-color-primary)" },
  },
});

const Bar = styled("div", {
  base: {
    position: "absolute",
    insetBlock: 0,
    insetInlineStart: 0,
    background: "var(--md-sys-color-primary-container)",
    transition: "width 0.3s ease",
    pointerEvents: "none",
  },
});

const OptionText = styled("span", {
  base: { position: "relative", wordBreak: "break-word" },
});

const Count = styled("span", {
  base: {
    position: "relative",
    flexShrink: 0,
    opacity: 0.8,
    fontSize: "0.9em",
  },
});

const Footer = styled("div", {
  base: { fontSize: "0.8em", opacity: 0.7, marginTop: "2px" },
});
