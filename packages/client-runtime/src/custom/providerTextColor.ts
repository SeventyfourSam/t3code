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

export function providerTextColor(driver?: string | null, accent?: string | null) {
  if (accent && /^#[\da-f]{6}$/i.test(accent)) return accent;
  return driver ? colors[driver] : undefined;
}
