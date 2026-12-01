import { createFormControl, createFormGroup } from "solid-forms";
import { createSignal } from "solid-js";

import { Column, Dialog, DialogProps, Form2, Text } from "@revolt/ui";

import {
  POLL_MAX_OPTION,
  POLL_MAX_OPTIONS,
  POLL_MAX_QUESTION,
  POLL_MIN_OPTIONS,
  buildPoll,
} from "@revolt/common/lib/vortexiaPoll";

import { useModals } from "..";
import { Modals } from "../types";

/**
 * VortexiaChat: create a poll ("куда пойдём?")
 */
export function VortexiaPollModal(
  props: DialogProps & Modals & { type: "vortexia_poll" },
) {
  const { showError } = useModals();
  const [problem, setProblem] = createSignal("");

  /* eslint-disable solid/reactivity */
  const group = createFormGroup({
    question: createFormControl(""),
    options: createFormControl(""),
  });
  /* eslint-enable solid/reactivity */

  function readOptions() {
    return group.controls.options.value
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async function onSubmit(): Promise<void> {
    const question = group.controls.question.value.trim();
    const options = readOptions();

    if (!question) return void setProblem("Напишите вопрос.");
    if (options.length < POLL_MIN_OPTIONS)
      return void setProblem(
        `Нужно хотя бы ${POLL_MIN_OPTIONS} варианта — каждый с новой строки.`,
      );
    if (options.length > POLL_MAX_OPTIONS)
      return void setProblem(`Не больше ${POLL_MAX_OPTIONS} вариантов.`);
    if (options.some((o) => o.length > POLL_MAX_OPTION))
      return void setProblem(
        `Каждый вариант — не длиннее ${POLL_MAX_OPTION} символов.`,
      );

    setProblem("");
    try {
      await props.channel.sendMessage(buildPoll(question, options));
      props.onClose();
    } catch (error) {
      showError(error);
    }
  }

  const submit = Form2.useSubmitHandler(group, onSubmit);

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title="📊 Новый опрос"
      actions={[
        { text: "Отмена" },
        {
          text: "Создать",
          onClick: () => {
            onSubmit();
            return false;
          },
        },
      ]}
      isDisabled={group.isPending}
    >
      <form onSubmit={submit}>
        <Column>
          <Form2.TextField
            name="question"
            control={group.controls.question}
            label="Вопрос"
            placeholder="Куда пойдём сегодня?"
            maxlength={POLL_MAX_QUESTION}
            counter
          />
          <Form2.TextField
            name="options"
            control={group.controls.options}
            label={`Варианты — каждый с новой строки (от ${POLL_MIN_OPTIONS} до ${POLL_MAX_OPTIONS})`}
            placeholder={"DayZ\nCS-2\nMinecraft"}
            rows={6}
          />
          <Text class="label">
            Голосовать можно только один раз, голос можно поменять.
          </Text>
          {problem() && <Text class="label">⚠️ {problem()}</Text>}
        </Column>
      </form>
    </Dialog>
  );
}
