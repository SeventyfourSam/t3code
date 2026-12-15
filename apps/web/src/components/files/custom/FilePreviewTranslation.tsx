import { type EnvironmentId, fileTranslationId, type ThreadId } from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import { useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

export function encodeSvgDataUrl(svg: string | null | undefined): string | null {
  return svg == null
    ? null
    : `data:image/svg+xml;base64,${Base64.encode(new TextEncoder().encode(svg))}`;
}

export function useFilePreviewTranslation(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly relativePath: string | null;
  readonly hasAttachment: boolean;
  readonly fileData: { readonly contents: string; readonly truncated: boolean } | null;
  readonly hasReadError: boolean;
  readonly isFolder: boolean;
  readonly isMedia: boolean;
  readonly isSvg: boolean;
  readonly isPdf: boolean;
  readonly isDocument: boolean;
}) {
  const { environmentId, threadId, relativePath, hasAttachment, fileData, hasReadError, isSvg } =
    input;
  const gt = useGT();
  const key = relativePath !== null && !hasAttachment ? fileTranslationId(relativePath) : null;
  const queryData = useEnvironmentQuery(
    key
      ? orchestrationEnvironment.v2.translation({
          environmentId,
          input: { threadId, messageIds: [key], itemIds: [] },
        })
      : null,
  ).data;
  const state = queryData?.entries ? queryData : undefined;
  const control = useAtomCommand(orchestrationEnvironment.v2.controlTranslation);
  const entry = key ? state?.entries.find((candidate) => candidate.id === key) : undefined;
  const [preferredByKey, setPreferredByKey] = useState<Readonly<Record<string, string>>>({});
  const prefKey = relativePath !== null ? `${threadId}\0${relativePath}` : null;
  const mismatches = Boolean(
    entry &&
    fileData !== null &&
    (fileData.truncated || (entry.original !== undefined && entry.original !== fileData.contents)),
  );
  const matches = Boolean(entry && fileData !== null && !fileData.truncated && !mismatches);
  const preferred =
    prefKey !== null &&
    fileData !== null &&
    !fileData.truncated &&
    preferredByKey[prefKey] === fileData.contents;
  const readyText = matches ? entry?.text : undefined;
  const showing = Boolean(preferred && readyText !== undefined);
  const translating = Boolean(
    matches &&
    entry &&
    (entry.status === "queued" || entry.status === "working" || entry.status === "retrying"),
  );
  const available = Boolean(
    !hasAttachment &&
    relativePath !== null &&
    fileData !== null &&
    !fileData.truncated &&
    !input.isFolder &&
    (!input.isMedia || isSvg) &&
    !input.isPdf &&
    !input.isDocument &&
    state?.available === true,
  );
  const lastInvalidatedRef = useRef<string | null>(null);
  const sendControl = useEffectEvent(
    (
      action:
        | { type: "translateFile"; path: string; content: string }
        | { type: "removeFile"; path: string },
    ) => {
      void control({ environmentId, input: { threadId, action } });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes cached file translations when source contents change, truncate, or disappear
  useEffect(() => {
    if (!relativePath || hasAttachment || !entry) {
      lastInvalidatedRef.current = null;
      return;
    }
    if (hasReadError) {
      sendControl({ type: "removeFile", path: relativePath });
      return;
    }
    if (!fileData || !mismatches) {
      lastInvalidatedRef.current = null;
      return;
    }
    const invalidKey = `${threadId}\0${relativePath}\0${entry.original ?? ""}`;
    if (lastInvalidatedRef.current === invalidKey) return;
    lastInvalidatedRef.current = invalidKey;
    sendControl({ type: "removeFile", path: relativePath });
  }, [entry, fileData, hasAttachment, hasReadError, mismatches, relativePath, threadId]);

  const toggle = () => {
    if (!prefKey || !relativePath || !fileData) return;
    if (showing) {
      setPreferredByKey((current) => {
        if (!(prefKey in current)) return current;
        const next = { ...current };
        delete next[prefKey];
        return next;
      });
      return;
    }
    setPreferredByKey((current) => ({ ...current, [prefKey]: fileData.contents }));
    if (!matches || entry?.status === "failed" || entry?.status === "cancelled") {
      sendControl({ type: "translateFile", path: relativePath, content: fileData.contents });
    }
  };

  return {
    available,
    showing,
    translating,
    translatedSvg: isSvg && showing && readyText !== undefined ? readyText : null,
    displayContents: showing && readyText !== undefined ? readyText : fileData?.contents,
    label: translating
      ? matches && entry?.status === "retrying"
        ? gt`Retrying translation…`
        : gt`Translating…`
      : showing
        ? gt`Show original`
        : gt`Show translation`,
    pressed: showing || translating,
    icon: <LanguagesIcon className={cn("size-3.5", translating && "animate-pulse")} />,
    toggle,
  };
}
