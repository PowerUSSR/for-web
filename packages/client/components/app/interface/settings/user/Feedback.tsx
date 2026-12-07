import { useClient } from "@revolt/client";
import { FeedbackForm } from "@revolt/modal/modals/VortexiaFeedback";
import { Column, Text } from "@revolt/ui";

/**
 * VortexiaChat: feedback goes straight to the admin as a private message
 */
export function Feedback() {
  const client = useClient();

  return (
    <Column gap="lg">
      <Text class="label">
        Нашли ошибку или есть идея? Напишите здесь — сообщение придёт лично
        администратору VortexiaChat.
      </Text>
      <FeedbackForm client={client()!} />
    </Column>
  );
}
