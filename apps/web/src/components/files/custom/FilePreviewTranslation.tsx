/**
 * On-demand workspace file translation hook and SVG base64 data-URL helper for `FilePreviewPanel.tsx`.
 * Subscribes to `file:<path>` entries via `orchestrationEnvironment.v2.translation` and invalidates
 * stale cache entries when file contents change or truncate (React Compiler compatible).
 */
import { fileTranslationId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import { useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

export const encodeSvgDataUrl = (svg: string | null | undefined): string | null =>
  svg == null ? null : `data:image/svg+xml;base64,${Base64.encode(new TextEncoder().encode(svg))}`;

export function useFilePreviewTranslation(
  ref: ScopedThreadRef,
  relativePath: string | null,
  file: {
    readonly data: { readonly contents: string; readonly truncated: boolean } | null;
    readonly readError: unknown;
  },
  eligible: boolean,
  isSvg: boolean,
) {
  const { environmentId, threadId } = ref;
  const { data: fileData, readError } = file;
  const gt = useGT();
  const key = relativePath !== null ? fileTranslationId(relativePath) : null;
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
  const entry = key ? state?.entries.find((c) => c.id === key) : undefined;
  // Stores exact source `contents` per `threadId\0path` toggle so edited or truncated files revert
  // automatically without showing mismatched translations; `lastInvalidatedRef` deduplicates removals.
  const [preferredByKey, setPreferredByKey] = useState<Readonly<Record<string, string>>>({});
  const prefKey = relativePath !== null ? `${threadId}\0${relativePath}` : null;
  const mismatches = Boolean(
    entry &&
    fileData &&
    (fileData.truncated || (entry.original !== undefined && entry.original !== fileData.contents)),
  );
  const matches = Boolean(entry && fileData && !fileData.truncated && !mismatches);
  const readyText = matches ? entry?.text : undefined;
  const showing = Boolean(
    prefKey &&
    fileData &&
    !fileData.truncated &&
    preferredByKey[prefKey] === fileData.contents &&
    readyText !== undefined,
  );
  const translating = Boolean(
    matches &&
    entry &&
    (entry.status === "queued" || entry.status === "working" || entry.status === "retrying"),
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
    if (!relativePath || !entry) {
      lastInvalidatedRef.current = null;
      return;
    }
    if (readError) return sendControl({ type: "removeFile", path: relativePath });
    if (!fileData || !mismatches) {
      lastInvalidatedRef.current = null;
      return;
    }
    const invalidKey = `${threadId}\0${relativePath}\0${entry.original ?? ""}`;
    if (lastInvalidatedRef.current === invalidKey) return;
    lastInvalidatedRef.current = invalidKey;
    sendControl({ type: "removeFile", path: relativePath });
  }, [entry, fileData, mismatches, readError, relativePath, threadId]);

  const available = Boolean(
    eligible && relativePath !== null && fileData && !fileData.truncated && state?.available,
  );
  return {
    showing,
    translatedSvg: isSvg && showing && readyText !== undefined ? readyText : null,
    displayContents: showing && readyText !== undefined ? readyText : fileData?.contents,
    actionProps: available
      ? {
          label: translating
            ? matches && entry?.status === "retrying"
              ? gt`Retrying translation…`
              : gt`Translating…`
            : showing
              ? gt`Show original`
              : gt`Show translation`,
          pressed: showing || translating,
          children: <LanguagesIcon className={cn("size-3.5", translating && "animate-pulse")} />,
          onPress: () => {
            if (!prefKey || !relativePath || !fileData) return;
            if (showing) {
              setPreferredByKey((cur) => {
                if (!(prefKey in cur)) return cur;
                const next = { ...cur };
                delete next[prefKey];
                return next;
              });
              return;
            }
            setPreferredByKey((cur) => ({ ...cur, [prefKey]: fileData.contents }));
            if (!matches || entry?.status === "failed" || entry?.status === "cancelled") {
              sendControl({
                type: "translateFile",
                path: relativePath,
                content: fileData.contents,
              });
            }
          },
        }
      : null,
  };
}
