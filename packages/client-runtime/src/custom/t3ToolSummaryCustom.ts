/**
 * Localized work-log summary formatter for the custom `peek_image` MCP tool. Invoked by upstream
 * `packages/client-runtime/src/t3ToolSummary.ts` when summarizing collapsed tool-call rows.
 */
import { msg, part, plural, type M } from "gt-i18n";

export function summarizePeekImage(
  selected: ReadonlyArray<{
    readonly input: Record<string, unknown> | null | undefined;
    readonly output: Record<string, unknown> | null | undefined;
  }>,
  done: boolean,
  resolve: M,
): string {
  // Prefer server-reported `output.imageCount`, falling back to `input.paths.length` or 1 while pending.
  const count = selected.reduce((total, { input, output }) => {
    const reported = output?.imageCount;
    const paths = input?.paths;
    return (
      total +
      (typeof reported === "number" && reported > 0
        ? reported
        : Array.isArray(paths) && paths.length > 0
          ? paths.length
          : 1)
    );
  }, 0);
  return resolve(
    done
      ? msg`${plural({ count }, { one: part`Inspected ${{ count }} image`, other: part`Inspected ${{ count }} images` })}`
      : msg`${plural({ count }, { one: part`Tried to inspect ${{ count }} image`, other: part`Tried to inspect ${{ count }} images` })}`,
  );
}
