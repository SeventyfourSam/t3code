/**
 * Right-panel Session Details inspector displaying live context-segment breakdown, rules/memory
 * file audit with auxiliary model suggestions, provider cores, hot rollback zone, and SQLite split.
 * Mounted by `RightPanelSurfaceContent.tsx`; React Compiler compatible.
 */
import type {
  EnvironmentId,
  OrchestrationV2ContextSegmentKey,
  OrchestrationV2ThreadSessionCoreMetrics,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  DatabaseIcon,
  FileTextIcon,
  LayersIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatFullTimestamp } from "~/timestampFormat";
import { formatSessionBytes as fmtBytes } from "./ThreadDetailsSession";

const DRIVERS: Record<string, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  opencode: "OpenCode",
  pi: "Pi",
  muse: "Muse Code",
  grok: "Grok",
  kiro: "Kiro",
  fx: "fx",
};
const SEG_CLS: Record<OrchestrationV2ContextSegmentKey, string> = {
  base_overhead: "bg-muted-foreground/60",
  tool_outputs: "bg-warning",
  tool_calls: "bg-info",
  reasoning: "bg-primary",
  conversation: "bg-success",
  other: "bg-border",
};
const SEV_VAR = { high: "warning", warn: "secondary" } as const;
const CORE_DOT = {
  active: "bg-success",
  hot_retained: "bg-info",
  retired: "bg-muted-foreground",
  pruned: "bg-muted-foreground",
} as const;
const CARD = "flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2";
const ROW = "rounded-md border border-border/60 bg-background/60 px-2 py-1";
const PILL =
  "inline-flex items-center gap-1 rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-2xs tabular-nums";
const SUB = "flex flex-col gap-1 border-t border-border/60 pt-1.5";
const MUTED = "text-2xs text-muted-foreground";

const runRange = (a: number | null, b: number | null) =>
  a === null && b === null ? null : a !== null && b !== null && a !== b ? `${a}-${b}` : `${a ?? b}`;
const tok = (n: number) => {
  const a = Math.abs(n),
    s = n < 0 ? "-" : "";
  return a >= 1e6
    ? `${s}${(a / 1e6).toFixed(1)}M`
    : a >= 1e3
      ? `${s}${(a / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`
      : `${s}${a}`;
};
const signedTok = (d: number) => (d === 0 ? "0" : d > 0 ? `+${tok(d)}` : tok(d));
const driverModel = (d?: string | null, m?: string | null, fb = "") =>
  !d ? fb : m ? `${DRIVERS[d] ?? d} · ${m}` : (DRIVERS[d] ?? d);

// Collapses all pruned historical cores into one summary card so long-lived threads stay scannable.
function summarizePruned(cores: readonly OrchestrationV2ThreadSessionCoreMetrics[]) {
  if (!cores.length) return null;
  let freed = 0,
    compactions = 0,
    minFirst: number | null = null,
    maxLast: number | null = null,
    latest: (typeof cores)[number]["nativeHistoryPrunedAt"] = null;
  for (const c of cores) {
    freed += c.freedNativeBytes ?? 0;
    compactions += c.compactionCount;
    if (c.firstRunOrdinal !== null)
      minFirst = minFirst === null ? c.firstRunOrdinal : Math.min(minFirst, c.firstRunOrdinal);
    if (c.lastRunOrdinal !== null)
      maxLast = maxLast === null ? c.lastRunOrdinal : Math.max(maxLast, c.lastRunOrdinal);
    if (
      c.nativeHistoryPrunedAt &&
      (!latest || DateTime.toEpochMillis(c.nativeHistoryPrunedAt) > DateTime.toEpochMillis(latest))
    )
      latest = c.nativeHistoryPrunedAt;
  }
  return {
    count: cores.length,
    freed,
    compactions,
    range: runRange(minFirst, maxLast),
    latestIso: latest ? DateTime.formatIso(latest) : null,
  };
}

const Tag = ({
  v,
  c,
}: {
  v: "success" | "info" | "warning" | "secondary" | "outline";
  c: ReactNode;
}) => (
  <Badge variant={v} size="sm">
    {c}
  </Badge>
);

const Tip = ({ label, cls, children }: { label: string; cls: string; children: ReactNode }) => (
  <SharedTooltipTrigger label={label} render={<span className={cls} />}>
    {children}
  </SharedTooltipTrigger>
);

const Bar = ({ parts }: { parts: readonly (readonly [string, string, number])[] }) => (
  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
    {parts.map(([k, cls, pct]) => (
      <div key={k} className={cn("h-full", cls)} style={{ width: `${pct}%` }} />
    ))}
  </div>
);

const LegendList = ({
  cls,
  items,
}: {
  cls: string;
  items: readonly (readonly [string, string, ReactNode, ReactNode])[];
}) => (
  <div className={cls}>
    {items.map(([k, dot, label, value]) => (
      <div key={k} className="flex items-center justify-between gap-1.5">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-xs", dot)} />
          <span className="truncate">{label}</span>
        </span>
        <span className="shrink-0 font-mono tabular-nums text-foreground">{value}</span>
      </div>
    ))}
  </div>
);

function Section(p: {
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  title: ReactNode;
  meta?: ReactNode;
  metaCls?: string;
  cls?: string;
  empty?: { error?: string | null; pending: boolean; label: string } | false;
  children?: ReactNode;
}) {
  const Icon = p.icon;
  return (
    <section className={cn("flex flex-col gap-1.5", p.cls)}>
      <div className="flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
        <span className={Icon ? "inline-flex items-center gap-1" : undefined}>
          {Icon && <Icon className="size-3" aria-hidden />}
          {p.title}
        </span>
        {p.meta != null && <span className={p.metaCls}>{p.meta}</span>}
      </div>
      {p.empty ? (
        p.empty.error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-2xs text-destructive-foreground">
            {p.empty.error}
          </div>
        ) : p.empty.pending ? (
          <div className="rounded-lg border border-border bg-secondary/30 p-2.5 text-center text-2xs text-muted-foreground">
            {p.empty.label}
          </div>
        ) : null
      ) : (
        p.children
      )}
    </section>
  );
}

function CoreCard(p: {
  cls?: string | undefined;
  dot: string;
  title: ReactNode;
  badge: ReactNode;
  right: ReactNode;
  meta: readonly (string | false | null | undefined)[];
  footer?: ReactNode;
}) {
  return (
    <div className={cn(CARD, "gap-1", p.cls)}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", p.dot)} />
          <span className="truncate font-semibold text-foreground">{p.title}</span>
          {p.badge}
        </div>
        <span className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-foreground">
          {p.right}
        </span>
      </div>
      <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums", MUTED)}>
        {p.meta
          .filter((x): x is string => Boolean(x))
          .map((item) => (
            <span key={item}>{item}</span>
          ))}
      </div>
      {p.footer}
    </div>
  );
}

export function SessionDetailsPanel({
  environmentId,
  threadId,
  visible,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const tsFmt = usePrimarySettings((s) => s.timestampFormat);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<"reanalyze" | "rollover" | null>(null);

  // Passes `null` query keys while hidden to pause background RPC traffic until the tab is opened.
  const qArgs = visible ? { environmentId, input: { threadId } } : null;
  const metricsQ = useEnvironmentQuery(
    qArgs ? orchestrationEnvironment.threadSessionMetrics(qArgs) : null,
  );
  const contextQ = useEnvironmentQuery(
    qArgs ? orchestrationEnvironment.threadContextDetails(qArgs) : null,
  );
  const runReanalyze = useAtomCommand(orchestrationEnvironment.reanalyzeThreadContextFiles);
  const runRollover = useAtomCommand(orchestrationEnvironment.setThreadPendingRollover);
  const canRollover = useAtomValue(
    orchestrationEnvironment.setThreadPendingRollover.permissionAtom(environmentId),
  );
  const m = metricsQ.data;
  const d = contextQ.data;
  const auditRunning = d?.audit.status === "running";
  const refreshCtx = contextQ.refresh;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polling timer while background 58597 file audit is running.
  useEffect(() => {
    if (!visible || !auditRunning) return;
    const timer = window.setInterval(refreshCtx, 2_000);
    return () => window.clearInterval(timer);
  }, [visible, auditRunning, refreshCtx]);

  const runCmd = (kind: "reanalyze" | "rollover", p: Promise<unknown>, refresh: () => void) => {
    setBusy(kind);
    void p
      .catch(() => undefined)
      .finally(() => {
        setBusy((c) => (c === kind ? null : c));
        refresh();
      });
  };
  const copyBtn = (key: string, getValue: () => string) => {
    const copied = copiedKey === key;
    const Icon = copied ? CheckIcon : CopyIcon;
    return (
      <Button
        size="xs"
        variant="ghost"
        onClick={() => {
          void navigator.clipboard?.writeText(getValue());
          setCopiedKey(key);
          window.setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1_500);
        }}
      >
        <Icon className="size-3" aria-hidden />
        {copied ? gt`Copied` : gt`Copy`}
      </Button>
    );
  };

  const segLabels: Record<OrchestrationV2ContextSegmentKey, string> = {
    base_overhead: gt`Base & rules`,
    tool_outputs: gt`Tool outputs`,
    tool_calls: gt`Tool calls`,
    reasoning: gt`Reasoning`,
    conversation: gt`Conversation`,
    other: gt`Other`,
  };
  const refreshing = metricsQ.isPending || contextQ.isPending;
  const ctx = d?.context ?? null;
  const ctxPct =
    ctx?.maxTokens && ctx.maxTokens > 0
      ? Math.min(100, Math.round((ctx.usedTokens / ctx.maxTokens) * 1000) / 10)
      : null;
  const qaPct =
    m && m.sqlite.totalBytes > 0
      ? Math.max(4, Math.min(96, Math.round((m.sqlite.qaBytes / m.sqlite.totalBytes) * 100)))
      : 0;
  const liveCores = m?.cores.filter((c) => c.status !== "pruned") ?? [];
  const pruned = m ? summarizePruned(m.cores.filter((c) => c.status === "pruned")) : null;

  const fileGroups = d
    ? ([
        [
          "global",
          false,
          gt`Global`,
          `${fmtBytes(d.files.globalTotalBytes)} · ~${tok(d.files.globalInjectedTokens)} tok`,
          d.files.globalFiles,
          gt`No global CLAUDE.md / AGENTS.md / GEMINI.md found.`,
        ],
        [
          "project",
          true,
          gt`Project`,
          `${fmtBytes(d.files.projectTotalBytes)}${d.files.memoryTopicCount > 0 ? ` · ${gt`${{ count: d.files.memoryTopicCount }} memory docs`}` : ""}`,
          d.files.projectFiles,
          gt`No project AGENTS.md / CLAUDE.md / MEMORY.md found.`,
        ],
      ] as const)
    : [];
  const auditSummaries = d
    ? [
        [gt`Global`, d.audit.globalSummary],
        [gt`Project`, d.audit.projectSummary],
      ].filter((x): x is [string, string] => Boolean(x[1]))
    : [];
  const kpis = m
    ? ([
        [
          gt`Current storage`,
          fmtBytes(m.totals.totalBytes),
          gt`Native ${{ native: fmtBytes(m.totals.nativeBytes) }} · DB ${{ db: fmtBytes(m.totals.sqliteBytes) }}`,
        ],
        [
          gt`Session cores`,
          gt`${{ count: m.cores.length }} total`,
          gt`${{ active: m.totals.activeCoreCount }} active · ${{ retained: m.totals.retainedCoreCount }} hot · ${{ pruned: m.totals.prunedCoreCount }} pruned`,
        ],
        [
          m.activeProviderSupportsRollback ? gt`Hot rollback zone` : gt`Retention policy`,
          m.activeProviderSupportsRollback
            ? gt`Last ${{ count: m.hotZoneTurns.length }} turns`
            : gt`Active core only`,
          m.activeProviderSupportsRollback
            ? gt`Policy window: ${{ max: m.hotRollbackFormalTurns }} formal turns`
            : gt`Retired cores are pruned automatically`,
          undefined,
          "truncate",
        ],
        [
          gt`Freed native space`,
          fmtBytes(m.totals.freedNativeBytes),
          gt`${{ count: m.sqlite.prunedRunCount }} pruned history runs`,
          "text-success-foreground",
        ],
      ] as const)
    : [];
  const sqliteRows = m
    ? ([
        [
          "qa",
          "bg-success",
          gt`Conversation Q&A (kept permanently)`,
          gt`${{ runs: m.sqlite.qaRunCount }} turns · ${{ size: fmtBytes(m.sqlite.qaBytes) }}`,
        ],
        [
          "work",
          "bg-info",
          gt`Work items (tools, commands, reasoning)`,
          gt`${{ items: m.sqlite.workItemCount }} items · ${{ size: fmtBytes(m.sqlite.workItemBytes) }}`,
        ],
        [
          "pruned",
          "bg-border",
          gt`Pruned historical runs (Q&A only)`,
          gt`${{ runs: m.sqlite.prunedRunCount }} turns`,
        ],
      ] as const)
    : [];

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <h3 className="truncate text-xs font-semibold text-foreground">{gt`Session details`}</h3>
          {m?.pendingRollover && <Tag v="warning" c={gt`Rollover on next turn`} />}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {canRollover && m?.rolloverEnabled && (m.totals.activeCoreCount ?? 0) > 0 && (
            <Button
              size="xs"
              variant={m.pendingRollover ? "secondary" : "outline"}
              disabled={busy === "rollover"}
              onClick={() =>
                runCmd(
                  "rollover",
                  runRollover({
                    environmentId,
                    input: { threadId, pendingRollover: !m.pendingRollover },
                  }),
                  metricsQ.refresh,
                )
              }
            >
              {m.pendingRollover ? gt`Cancel rollover` : gt`Rollover next turn`}
            </Button>
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              metricsQ.refresh();
              contextQ.refresh();
            }}
          >
            <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} aria-hidden />
            {gt`Refresh`}
          </Button>
        </div>
      </div>

      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-2.5 text-xs">
          <Section
            icon={LayersIcon}
            title={gt`Current context`}
            metaCls="font-mono tabular-nums text-foreground"
            meta={
              ctx &&
              (ctx.maxTokens
                ? `${tok(ctx.usedTokens)} / ${tok(ctx.maxTokens)}${ctxPct !== null ? ` (${ctxPct}%)` : ""}`
                : `${tok(ctx.usedTokens)} tok`)
            }
            empty={
              !ctx && {
                error: d ? null : contextQ.error,
                pending: contextQ.isPending,
                label: gt`Inspecting context composition...`,
              }
            }
          >
            {ctx && (
              <div className={CARD}>
                <div
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 tabular-nums",
                    MUTED,
                  )}
                >
                  <span>{driverModel(ctx.driver, ctx.model, gt`Active core`)}</span>
                  <div className="flex items-center gap-2 font-mono">
                    {ctx.cacheHitPct !== null && (
                      <span>{gt`Cache ${{ pct: ctx.cacheHitPct }}%`}</span>
                    )}
                    {ctx.avgDeltaPerStep !== null && (
                      <span>{gt`Avg ${{ delta: signedTok(ctx.avgDeltaPerStep) }}/step`}</span>
                    )}
                  </div>
                </div>
                {ctx.segments.length > 0 ? (
                  <>
                    <Bar
                      parts={ctx.segments.map((s) => [
                        s.key,
                        SEG_CLS[s.key],
                        Math.max(2, s.sharePct),
                      ])}
                    />
                    <LegendList
                      cls="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs"
                      items={ctx.segments.map((s) => [
                        s.key,
                        SEG_CLS[s.key],
                        segLabels[s.key],
                        `${tok(s.tokens)} (${s.sharePct}%)`,
                      ])}
                    />
                  </>
                ) : (
                  <span className={MUTED}>{gt`No active context tokens recorded yet.`}</span>
                )}
                {ctx.topTools.length > 0 && (
                  <div className={SUB}>
                    <span className={MUTED}>{gt`Top tools`}</span>
                    <div className="flex flex-wrap gap-1">
                      {ctx.topTools.map((t) => (
                        <span key={t.toolName} className={cn(PILL, "text-foreground")}>
                          <span className="max-w-28 truncate">{t.toolName}</span>
                          <span className="text-muted-foreground">
                            {t.calls}× · {tok(t.tokens)}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {ctx.recentGrowth.length > 1 && (
                  <div className={SUB}>
                    <div className={cn("flex items-center justify-between", MUTED)}>
                      <span>{gt`Recent step growth`}</span>
                      <span className="font-mono tabular-nums">{gt`${{ count: ctx.stepCount }} steps`}</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {ctx.recentGrowth.map((st) => (
                        <Tip
                          key={st.stepIndex}
                          label={gt`Step #${{ step: st.stepIndex }}: ${{ total: tok(st.inputTokens) }} tok`}
                          cls={cn(
                            PILL,
                            "cursor-default",
                            st.deltaTokens >= 5_000
                              ? "border-warning/50 text-warning-foreground"
                              : st.deltaTokens < 0
                                ? "border-success/50 text-success-foreground"
                                : "text-muted-foreground",
                          )}
                        >
                          <span>#{st.stepIndex}</span>
                          <span>{signedTok(st.deltaTokens)}</span>
                        </Tip>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </Section>

          {d && (
            <Section
              icon={FileTextIcon}
              title={gt`Rules & memory files`}
              metaCls="font-mono tabular-nums"
              meta={gt`Injected ~${{ tokens: tok(d.files.globalInjectedTokens + d.files.projectInjectedTokens) }}`}
            >
              <div className={CARD}>
                {fileGroups.map(([k, div, title, meta, list, empty]) => (
                  <div key={k} className={div ? SUB : "flex flex-col gap-1"}>
                    <div className={cn("flex items-center justify-between", MUTED)}>
                      <span className="font-medium text-foreground">{title}</span>
                      <span className="font-mono tabular-nums">{meta}</span>
                    </div>
                    {list.length === 0 ? (
                      <span className={MUTED}>{empty}</span>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {list.map((f) => (
                          <div
                            key={f.path}
                            className={cn("flex items-center justify-between gap-2", ROW)}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <Tip label={f.path} cls="truncate font-mono text-2xs text-foreground">
                                {f.displayName}
                              </Tip>
                              {f.isUpstreamRepo && <Tag v="outline" c={gt`Upstream`} />}
                              {f.health === "bloat" ? (
                                <Tag v="warning" c={gt`Bloated`} />
                              ) : f.health === "warn" ? (
                                <Tag v="secondary" c={gt`Large`} />
                              ) : null}
                            </div>
                            <span className={cn("shrink-0 font-mono tabular-nums", MUTED)}>
                              {fmtBytes(f.bytes)} · {gt`${{ lines: f.lines }}L`} · ~
                              {tok(f.estimatedTokens)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                <div className={cn(SUB, "gap-1.5")}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <BotIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="text-2xs font-medium text-foreground">{gt`Aux model advice`}</span>
                      {auditRunning ? (
                        <Tag v="info" c={gt`Analyzing...`} />
                      ) : d.audit.status === "error" ? (
                        <Tag v="warning" c={gt`Failed`} />
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {d.audit.suggestions.length > 0 &&
                        copyBtn("audit-advice", () =>
                          [
                            ...(d.audit.globalSummary ? [`全局：${d.audit.globalSummary}`] : []),
                            ...(d.audit.projectSummary ? [`项目：${d.audit.projectSummary}`] : []),
                            ...d.audit.suggestions.map(
                              (s) =>
                                `- [${s.scope === "global" ? "全局" : "项目"}] ${s.file}: ${s.action} - ${s.reason}${s.estimatedSavings ? `（${s.estimatedSavings}）` : ""}`,
                            ),
                          ].join("\n"),
                        )}
                      {d.audit.status !== "idle" && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy === "reanalyze" || auditRunning}
                          onClick={() =>
                            runCmd(
                              "reanalyze",
                              runReanalyze({
                                environmentId,
                                input: { threadId, forceAudit: true },
                              }),
                              contextQ.refresh,
                            )
                          }
                        >
                          <RefreshCwIcon
                            className={cn(
                              "size-3",
                              (busy === "reanalyze" || auditRunning) && "animate-spin",
                            )}
                            aria-hidden
                          />
                          {gt`Re-analyze`}
                        </Button>
                      )}
                    </div>
                  </div>
                  {d.audit.error && (
                    <div className="text-2xs text-warning-foreground">{d.audit.error}</div>
                  )}
                  {auditSummaries.length > 0 ? (
                    <div className={cn("flex flex-col gap-1 leading-relaxed", MUTED)}>
                      {auditSummaries.map(([lbl, text]) => (
                        <div key={lbl}>
                          <span className="font-medium text-foreground">{lbl}: </span>
                          {text}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <span className={MUTED}>
                      {auditRunning
                        ? gt`Files changed; generating summary and suggestions...`
                        : gt`No rule or memory files to analyze.`}
                    </span>
                  )}
                  {d.audit.suggestions.length > 0 && (
                    <div className="flex flex-col gap-1">
                      {d.audit.suggestions.map((s) => (
                        <div
                          key={`${s.scope}:${s.file}:${s.action}:${s.reason}`}
                          className={cn("flex flex-col gap-0.5 text-2xs", ROW)}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1">
                              <Tag
                                v={SEV_VAR[s.severity as keyof typeof SEV_VAR] ?? "outline"}
                                c={s.scope === "global" ? gt`Global` : gt`Project`}
                              />
                              <span className="truncate font-mono font-medium text-foreground">
                                {s.file}
                              </span>
                            </div>
                            {s.estimatedSavings && (
                              <span className="shrink-0 font-mono text-2xs text-success-foreground">
                                {s.estimatedSavings}
                              </span>
                            )}
                          </div>
                          <div className="text-muted-foreground">
                            <span className="font-medium text-foreground">{s.action}: </span>
                            {s.reason}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </Section>
          )}

          <Section
            cls="gap-2"
            title={gt`Session storage & cores`}
            metaCls="font-mono tabular-nums"
            meta={m && fmtBytes(m.totals.totalBytes)}
            empty={
              !m && {
                error: metricsQ.error,
                pending: metricsQ.isPending,
                label: gt`Measuring session storage...`,
              }
            }
          >
            {m && (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  {kpis.map(([label, value, detail, valCls, detCls]) => (
                    <div
                      key={label}
                      className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2 py-1.5"
                    >
                      <span className={MUTED}>{label}</span>
                      <span
                        className={cn("text-xs font-semibold tabular-nums text-foreground", valCls)}
                      >
                        {value}
                      </span>
                      <span className={cn("tabular-nums", MUTED, detCls)}>{detail}</span>
                    </div>
                  ))}
                </div>
                <Section title={gt`Provider cores`} meta={gt`Newest first`}>
                  {liveCores.length === 0 && !pruned ? (
                    <div
                      className={cn(CARD, "p-2.5", MUTED)}
                    >{gt`No provider core created yet.`}</div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {liveCores.map((core) => {
                        const range = runRange(core.firstRunOrdinal, core.lastRunOrdinal);
                        return (
                          <CoreCard
                            key={core.providerThreadId}
                            cls={
                              core.status === "active"
                                ? "border-success/40 bg-success/5"
                                : undefined
                            }
                            dot={CORE_DOT[core.status]}
                            title={gt`Core #${{ index: core.coreIndex }}`}
                            badge={
                              core.status === "active" ? (
                                <Tag v="success" c={gt`Active`} />
                              ) : core.status === "hot_retained" ? (
                                <Tag
                                  v="info"
                                  c={core.rollbackable ? gt`Hot zone · Rollbackable` : gt`Hot zone`}
                                />
                              ) : (
                                <Tag v="secondary" c={gt`Retired`} />
                              )
                            }
                            right={fmtBytes(core.nativeStorageBytes)}
                            meta={[
                              driverModel(core.driver, core.model),
                              range !== null && gt`Turns ${{ range }}`,
                              gt`${{ count: core.compactionCount }} compactions`,
                              formatFullTimestamp(DateTime.formatIso(core.createdAt), tsFmt),
                            ]}
                            footer={
                              core.nativeSessionId !== null && (
                                <div
                                  className={cn(
                                    "flex items-center justify-between gap-2 border-t border-border/60 pt-1",
                                    MUTED,
                                  )}
                                >
                                  <span className="min-w-0 truncate font-mono">
                                    {core.nativeSessionId}
                                  </span>
                                  {copyBtn(core.nativeSessionId, () => core.nativeSessionId!)}
                                </div>
                              )
                            }
                          />
                        );
                      })}
                      {pruned && (
                        <CoreCard
                          cls="bg-secondary/20 opacity-80"
                          dot="bg-muted-foreground"
                          title={gt`Pruned cores (${{ count: pruned.count }})`}
                          badge={<Tag v="outline" c={gt`Native pruned`} />}
                          right={
                            pruned.freed > 0 ? gt`Freed ${{ size: fmtBytes(pruned.freed) }}` : "0 B"
                          }
                          meta={[
                            pruned.range !== null && gt`Turns ${{ range: pruned.range }}`,
                            gt`${{ count: pruned.compactions }} compactions`,
                            pruned.latestIso !== null &&
                              gt`Last pruned ${{ time: formatFullTimestamp(pruned.latestIso, tsFmt) }}`,
                          ]}
                        />
                      )}
                    </div>
                  )}
                </Section>
                {m.activeProviderSupportsRollback && (
                  <Section
                    cls="gap-1"
                    title={gt`Hot rollback anchors`}
                    meta={gt`Formal user turns only`}
                  >
                    <div className={cn(CARD, "gap-1.5")}>
                      {m.hotZoneTurns.length === 0 ? (
                        <span
                          className={MUTED}
                        >{gt`No formal rollbackable turns recorded yet.`}</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {m.hotZoneTurns.map((t) => (
                            <Tip
                              key={t.runId}
                              label={t.userMessagePreview || gt`Turn #${{ ordinal: t.ordinal }}`}
                              cls={cn(PILL, "cursor-default border-border text-foreground")}
                            >
                              <span>#{t.ordinal}</span>
                              {t.coreIndex !== null && (
                                <span className="text-muted-foreground">
                                  · {gt`Core #${{ index: t.coreIndex }}`}
                                </span>
                              )}
                            </Tip>
                          ))}
                        </div>
                      )}
                      {m.turnsUntilNextCoreRetire !== null && m.nextRetireCoreIndex !== null && (
                        <p className={MUTED}>
                          {m.nextRetireCoreBytes !== null && m.nextRetireCoreBytes > 0
                            ? gt`${{ turns: m.turnsUntilNextCoreRetire }} more formal turns until Core #${{ core: m.nextRetireCoreIndex }} leaves the hot zone and frees ${{ size: fmtBytes(m.nextRetireCoreBytes) }}.`
                            : gt`${{ turns: m.turnsUntilNextCoreRetire }} more formal turns until Core #${{ core: m.nextRetireCoreIndex }} leaves the hot zone.`}
                        </p>
                      )}
                    </div>
                  </Section>
                )}
                <Section
                  cls="gap-1"
                  title={gt`Local database (SQLite)`}
                  metaCls="font-mono tabular-nums"
                  meta={fmtBytes(m.sqlite.totalBytes)}
                >
                  <div className={cn(CARD, "gap-1.5")}>
                    <Bar
                      parts={
                        m.sqlite.totalBytes > 0
                          ? [
                              ["qa", "bg-success", qaPct],
                              ["work", "bg-info", 100 - qaPct],
                            ]
                          : []
                      }
                    />
                    <LegendList cls="flex flex-col gap-0.5 text-2xs" items={sqliteRows} />
                  </div>
                </Section>
              </>
            )}
          </Section>
        </div>
      </ScrollArea>
    </div>
  );
}
