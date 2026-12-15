import { type EnvironmentId, fileTranslationId, type ThreadId } from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import { useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useAtomCommand } from "~/state/use-atom-command";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { cn } from "~/lib/utils";

export function encodeSvgDataUrl(svg: string | null | undefined): string | null {
  if (svg === null || svg === undefined) return null;
  return `data:image/svg+xml;base64,${Base64.encode(new TextEncoder().encode(svg))}`;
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
  const {
    environmentId,
    threadId,
    relativePath,
    hasAttachment,
    fileData,
    hasReadError,
    isFolder,
    isMedia,
    isSvg,
    isPdf,
    isDocument,
  } = input;
  const gt = useGT();
  const key = relativePath !== null && !hasAttachment ? fileTranslationId(relativePath) : null;
  const state = useEnvironmentQuery(
    key
      ? orchestrationEnvironment.v2.translation({
          environmentId,
          input: { threadId, messageIds: [key], itemIds: [] },
        })
      : null,
  ).data;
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
  const retrying = Boolean(matches && entry?.status === "retrying");
  const available = Boolean(
    !hasAttachment &&
    relativePath !== null &&
    fileData !== null &&
    !fileData.truncated &&
    !isFolder &&
    (!isMedia || isSvg) &&
    !isPdf &&
    !isDocument &&
    state?.available === true,
  );
  const lastInvalidatedRef = useRef<string | null>(null);
  const triggerTranslate = useEffectEvent((path: string, content: string) => {
    void control({
      environmentId,
      input: { threadId, action: { type: "translateFile", path, content } },
    });
  });
  const triggerRemove = useEffectEvent((path: string) => {
    void control({
      environmentId,
      input: { threadId, action: { type: "removeFile", path } },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deletes cached file translations when source contents change or become truncated
  useEffect(() => {
    if (!relativePath || hasAttachment || !fileData || !entry) {
      lastInvalidatedRef.current = null;
      return;
    }
    if (mismatches) {
      const invalidKey = `${threadId}\0${relativePath}\0${entry.original ?? ""}`;
      if (lastInvalidatedRef.current === invalidKey) return;
      lastInvalidatedRef.current = invalidKey;
      triggerRemove(relativePath);
    } else {
      lastInvalidatedRef.current = null;
    }
  }, [entry, fileData, hasAttachment, mismatches, relativePath, threadId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up cached file translations when the source file disappears
  useEffect(() => {
    if (!relativePath || hasAttachment || !hasReadError || !entry) return;
    triggerRemove(relativePath);
  }, [entry, hasAttachment, hasReadError, relativePath]);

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
      triggerTranslate(relativePath, fileData.contents);
    }
  };

  return {
    available,
    showing,
    translating,
    translatedSvg: isSvg && showing && readyText !== undefined ? readyText : null,
    displayContents: showing && readyText !== undefined ? readyText : fileData?.contents,
    label: translating
      ? retrying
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
