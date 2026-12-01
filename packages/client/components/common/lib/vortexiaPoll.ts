import type { API, Message } from "stoat.js";

/**
 * VortexiaChat polls.
 *
 * A poll is an ordinary message:
 *   📊 **Опрос:** <question>
 *   1️⃣ <option 1>
 *   2️⃣ <option 2>
 * whose reactions are restricted to 1️⃣ 2️⃣ … so people can only vote with them.
 * Our client draws such a message as a poll card; other clients still see
 * readable text with the vote reactions.
 */

export const POLL_PREFIX = "📊 **Опрос:** ";

export const POLL_EMOJIS = [
  "1️⃣",
  "2️⃣",
  "3️⃣",
  "4️⃣",
  "5️⃣",
  "6️⃣",
  "7️⃣",
  "8️⃣",
  "9️⃣",
  "🔟",
];

export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = POLL_EMOJIS.length;
export const POLL_MAX_QUESTION = 200;
export const POLL_MAX_OPTION = 100;

export interface Poll {
  question: string;
  options: { emoji: string; text: string }[];
}

/**
 * Build the message to send for a poll
 */
export function buildPoll(
  question: string,
  options: string[],
): API.DataMessageSend {
  const lines = options.map((text, i) => `${POLL_EMOJIS[i]} ${text}`);
  return {
    content: `${POLL_PREFIX}${question}\n\n${lines.join("\n")}`,
    interactions: {
      reactions: POLL_EMOJIS.slice(0, options.length),
      restrict_reactions: true,
    },
  };
}

/**
 * Read a poll back from a message, or undefined if it is not a poll
 */
export function parsePoll(message: Message): Poll | undefined {
  const content = message.content;
  const interactions = message.interactions;
  if (!content?.startsWith(POLL_PREFIX)) return;
  if (!interactions?.restrict_reactions || !interactions.reactions?.length)
    return;

  const [head, ...rest] = content.slice(POLL_PREFIX.length).split("\n");
  const options: Poll["options"] = [];
  for (const line of rest) {
    const emoji = POLL_EMOJIS.find((e) => line.startsWith(e + " "));
    if (emoji && interactions.reactions.includes(emoji)) {
      options.push({ emoji, text: line.slice(emoji.length + 1) });
    }
  }
  if (options.length < POLL_MIN_OPTIONS) return;
  return { question: head.trim(), options };
}
