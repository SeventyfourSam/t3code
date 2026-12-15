import { useDraggable } from "@dnd-kit/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { ComponentProps } from "react";

import { useThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { SidebarThreadRow } from "../SidebarThreadRow";

type CustomDraggableThreadRowProps = Omit<
  ComponentProps<typeof SidebarThreadRow>,
  "sortable" | "dropVerb" | "dragOverPinned"
> & {
  dragId: string;
  dragDisabled: boolean;
};

export function CustomDraggableThreadRow({
  dragId,
  dragDisabled,
  ...rowProps
}: CustomDraggableThreadRowProps) {
  const canOperateThread = useEnvironmentScope(
    rowProps.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef } = useDraggable({
    id: dragId,
    disabled: dragDisabled || !canOperateThread,
  });
  const liveThread = useThreadShell(
    scopeThreadRef(rowProps.thread.environmentId, rowProps.thread.id),
  );
  const thread =
    liveThread === null
      ? rowProps.thread
      : rowProps.thread.runtime !== null
        ? asLaunchingThread(liveThread)
        : liveThread;
  return (
    <SidebarThreadRow
      key={rowProps.variant}
      {...rowProps}
      thread={thread}
      sortable={{
        listeners,
        setNodeRef,
        transform: null,
        transition: undefined,
        isDragging: false,
      }}
      dropVerb={null}
      dragOverPinned={false}
    />
  );
}
