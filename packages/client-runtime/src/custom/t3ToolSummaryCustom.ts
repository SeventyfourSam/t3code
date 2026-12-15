import { msg, part, plural, type M } from "gt-i18n";

export function summarizePeekImage(
  selected: ReadonlyArray<{
    readonly input: Record<string, unknown> | null | undefined;
    readonly output: Record<string, unknown> | null | undefined;
  }>,
  done: boolean,
  resolve: M,
): string {
  const count = selected.reduce((total, call) => {
    const reported = call.output?.imageCount;
    if (typeof reported === "number" && reported > 0) return total + reported;
    const paths = call.input?.paths;
    return total + (Array.isArray(paths) && paths.length > 0 ? paths.length : 1);
  }, 0);
  return done
    ? resolve(
        msg`${plural(
          { count },
          {
            one: part`Inspected ${{ count }} image`,
            other: part`Inspected ${{ count }} images`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`Tried to inspect ${{ count }} image`,
            other: part`Tried to inspect ${{ count }} images`,
          },
        )}`,
      );
}
