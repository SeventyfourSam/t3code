export function formatSessionBytes(bytes: number | null): string {
  if (bytes === null) return "-";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0
    ? `${Math.round(value)} B`
    : `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}
