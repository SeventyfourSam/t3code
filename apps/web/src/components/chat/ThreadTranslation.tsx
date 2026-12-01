import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { isClaudeTranslationInstance, MessageId as MessageKey } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useState } from "react";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

type ThreadTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

function useThreadTranslation(
  target: ThreadTarget | null,
  messageId?: MessageId,
  itemId?: TurnItemId,
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const config = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude =
    shell &&
    config &&
    isClaudeTranslationInstance(config.providerInstances, shell.modelSelection.instanceId);
  const state = useEnvironmentQuery(
    target && ((!messageId && !itemId) || (claude && config.translation))
      ? orchestrationEnvironment.v2.translation({
          environmentId: target.environmentId,
          input: {
            threadId: target.threadId,
            messageIds: messageId ? [messageId] : [],
            itemIds: itemId ? [itemId] : [],
          },
        })
      : null,
  ).data;
  return { state, isClaude: Boolean(claude) };
}

export function useTranslatedText(
  target: ThreadTarget | null,
  source: { readonly messageId: MessageId } | { readonly itemId: TurnItemId },
  original: string,
  sent = false,
) {
  const gt = useGT();
  const [preferTranslation, setPreferTranslation] = useState<boolean | null>(null);
  const messageId = "messageId" in source ? source.messageId : undefined;
  const itemId = "itemId" in source ? source.itemId : undefined;
  const { state, isClaude } = useThreadTranslation(target, messageId, itemId);
  const entry = state?.entries.find((candidate) => candidate.id === (messageId ?? itemId));
  const current =
    !sent || entry?.text === original || entry?.original === original ? entry : undefined;
  const translated = current?.text;
  const sentOriginal = current?.original;
  const showTranslated = preferTranslation ?? (!sent && state?.enabled === true);
  const text = showTranslated ? (translated ?? original) : (sentOriginal ?? original);
  const toggleLabel = showTranslated ? gt("Show original") : gt("Show translation");
  const action = translated ? (
    <SharedTooltipTrigger
      label={toggleLabel}
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={toggleLabel}
          onClick={() => setPreferTranslation(!showTranslated)}
        />
      }
    >
      <LanguagesIcon className="size-3" />
    </SharedTooltipTrigger>
  ) : target && entry?.status === "failed" && !sent ? (
    <RetryTranslation target={target} id={entry.id} />
  ) : null;
  return { text, action, isClaude, showingTranslation: Boolean(showTranslated && translated) };
}

function RetryTranslation({ target, id }: { target: ThreadTarget; id: string }) {
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!canOperate) return null;
  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={() =>
        void run({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, action: { type: "retry", id } },
        })
      }
    >
      <T>Retry translation</T>
    </Button>
  );
}

export function useThreadTranslationToggle(target: ThreadTarget) {
  const { state } = useThreadTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!canOperate || !state?.available) return null;
  return {
    enabled: state.enabled,
    toggle: () =>
      void run({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          action: { type: "setEnabled", enabled: !state.enabled },
        },
      }),
  };
}

export function ThreadTranslationControls({ target }: { target: ThreadTarget }) {
  const { state } = useThreadTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!state) return null;
  const pending = state.entries.filter(
    (entry) => entry.delivery === "pending" || entry.delivery === "dispatching",
  );
  if (pending.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1 pb-1">
      {pending.map((entry) => (
        <div
          key={entry.id}
          className="flex w-full min-w-0 items-center gap-2 text-xs"
          role="status"
        >
          <span className="shrink-0 text-muted-foreground">
            {entry.status === "retrying" ? (
              <T>Retrying translation…</T>
            ) : (
              <T>Translating before sending…</T>
            )}
          </span>
          <span className="min-w-0 truncate">{entry.original}</span>
          {canOperate && entry.delivery === "pending" ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void run({
                  environmentId: target.environmentId,
                  input: {
                    threadId: target.threadId,
                    action: { type: "cancel", messageId: MessageKey.make(entry.id) },
                  },
                })
              }
            >
              <T>Cancel send</T>
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
