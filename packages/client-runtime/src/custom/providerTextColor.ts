/**
 * Resolves a provider's CSS hex accent color for thread prose accents, honoring a valid 6-digit
 * server `accent` override before driver defaults. Used by web `ThreadTranslation.tsx` and mobile
 * `ThreadDetailScreen.tsx`.
 */
const colors: Readonly<Record<string, string>> = {
  claudeAgent: "#d97757",
  codex: "#479c91",
  antigravity: "#9380d6",
  cursor: "#7694ad",
  grok: "#999aab",
  fx: "#c99441",
  kiro: "#a37cda",
  muse: "#548ee0",
  pi: "#68a07c",
  opencode: "#5b9bbd",
};

export const providerTextColor = (driver?: string | null, accent?: string | null) =>
  accent && /^#[\da-f]{6}$/i.test(accent) ? accent : driver ? colors[driver] : undefined;
