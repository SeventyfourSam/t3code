/**
 * Synchronous `node:sqlite` store for minute-level traffic buckets, cold-start audit events, and latest alert state.
 * Owned by `TrafficMonitorService.ts`; persists in `<stateDir>/traffic.sqlite3` (WAL, `synchronous=NORMAL`).
 * Supplies KPI rollups, aligned timeline buckets, top domains/processes, and thread idle-violation counts.
 */
import * as NodeSqlite from "node:sqlite";
import type * as C from "@t3tools/contracts";

export interface TrafficDeltaEntry {
  readonly minuteMs: number;
  readonly process: string;
  readonly host: string;
  readonly proxy: string;
  readonly isT3: boolean;
  readonly isMetered: boolean;
  readonly isIdle: boolean;
  readonly uploadBytes: number;
  readonly downloadBytes: number;
  readonly connections: number;
}

type Arg = NodeSqlite.SQLInputValue;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const splitProcs = (raw: string | null | undefined) =>
  (raw ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
const parseAdvice = (raw: unknown): string[] => {
  try {
    const p: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
    return Array.isArray(p) ? p.filter((e): e is string => typeof e === "string") : [];
  } catch {
    return [];
  }
};
const EMPTY_KPI = {
  meteredBytes: 0,
  meteredUploadBytes: 0,
  meteredDownloadBytes: 0,
  t3ActiveBytes: 0,
  t3IdleBytes: 0,
  externalMeteredBytes: 0,
  totalBytes: 0,
  coldStartCount: 0,
  idleViolationCount: 0,
};

export class TrafficStore {
  private readonly db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS traffic_minute_buckets (
  minute_ms INTEGER NOT NULL, process TEXT NOT NULL, host TEXT NOT NULL, proxy TEXT NOT NULL,
  is_t3 INTEGER NOT NULL, is_metered INTEGER NOT NULL, is_idle INTEGER NOT NULL,
  upload_bytes INTEGER NOT NULL DEFAULT 0, download_bytes INTEGER NOT NULL DEFAULT 0,
  connections INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (minute_ms, process, host, proxy, is_idle));
CREATE INDEX IF NOT EXISTS idx_traffic_buckets_minute ON traffic_minute_buckets(minute_ms);
CREATE TABLE IF NOT EXISTS traffic_cold_starts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, provider TEXT NOT NULL,
  reason TEXT NOT NULL, thread_id TEXT, is_idle INTEGER NOT NULL, whitelisted INTEGER NOT NULL,
  duration_ms INTEGER, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_traffic_cold_starts_at ON traffic_cold_starts(at);
CREATE INDEX IF NOT EXISTS idx_traffic_cold_starts_thread ON traffic_cold_starts(thread_id, at);
CREATE TABLE IF NOT EXISTS traffic_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, kind TEXT NOT NULL,
  severity TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, root_cause TEXT,
  advice_json TEXT NOT NULL, should_notify INTEGER NOT NULL DEFAULT 0,
  notified_at INTEGER, acknowledged_at INTEGER, model TEXT);
CREATE INDEX IF NOT EXISTS idx_traffic_alerts_created ON traffic_alerts(created_at);`);
  }

  private run = (sql: string, a: Arg[] = []) => this.db.prepare(sql).run(...a);
  private one = <T>(sql: string, a: Arg[] = []) => this.db.prepare(sql).get(...a) as T | undefined;
  private all = <T>(sql: string, a: Arg[] = []) => this.db.prepare(sql).all(...a) as unknown as T[];

  close = () => this.db.close();

  // Batch-upserts inside one transaction; `MAX` keeps `is_t3`/`is_metered` sticky if classification changes mid-minute.
  recordTrafficDeltas(entries: ReadonlyArray<TrafficDeltaEntry>) {
    if (!entries.length) return;
    const stmt = this.db.prepare(
      "INSERT INTO traffic_minute_buckets (minute_ms,process,host,proxy,is_t3,is_metered,is_idle,upload_bytes,download_bytes,connections) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (minute_ms,process,host,proxy,is_idle) DO UPDATE SET is_t3=MAX(is_t3,excluded.is_t3), is_metered=MAX(is_metered,excluded.is_metered), upload_bytes=upload_bytes+excluded.upload_bytes, download_bytes=download_bytes+excluded.download_bytes, connections=connections+excluded.connections",
    );
    this.db.exec("BEGIN");
    try {
      for (const e of entries)
        stmt.run(
          e.minuteMs,
          e.process,
          e.host,
          e.proxy,
          Number(e.isT3),
          Number(e.isMetered),
          Number(e.isIdle),
          e.uploadBytes,
          e.downloadBytes,
          e.connections,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordColdStart(i: Omit<C.TrafficColdStartRecord, "id">): C.TrafficColdStartRecord {
    const args = [
      i.at,
      i.provider,
      i.reason,
      i.threadId,
      Number(i.isIdle),
      Number(i.whitelisted),
      i.durationMs,
      i.detail,
    ];
    const id = Number(
      this.run(
        "INSERT INTO traffic_cold_starts (at,provider,reason,thread_id,is_idle,whitelisted,duration_ms,detail) VALUES (?,?,?,?,?,?,?,?)",
        args,
      ).lastInsertRowid,
    );
    return { id, ...i };
  }

  recordAlert(i: Omit<C.TrafficAlertRecord, "id" | "acknowledgedAt">): C.TrafficAlertRecord {
    const args = [
      i.createdAt,
      i.kind,
      i.severity,
      i.title,
      i.summary,
      i.rootCause,
      JSON.stringify(i.advice),
      Number(i.shouldNotify),
      i.notifiedAt,
      i.model,
    ];
    const id = Number(
      this.run(
        "INSERT INTO traffic_alerts (created_at,kind,severity,title,summary,root_cause,advice_json,should_notify,notified_at,acknowledged_at,model) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)",
        args,
      ).lastInsertRowid,
    );
    // Keep only the latest alert row so `traffic_alerts` acts as a single-slot current banner rather than an archive.
    this.run("DELETE FROM traffic_alerts WHERE id != ?", [id]);
    return { id, ...i, advice: [...i.advice], acknowledgedAt: null };
  }

  markAlertNotified = (id: number, at: number) =>
    void this.run("UPDATE traffic_alerts SET notified_at=? WHERE id=?", [at, id]);
  acknowledgeAlerts = (id: number | undefined, at: number) =>
    Number(
      id !== undefined
        ? this.run(
            "UPDATE traffic_alerts SET acknowledged_at=? WHERE id=? AND acknowledged_at IS NULL",
            [at, id],
          ).changes
        : this.run("UPDATE traffic_alerts SET acknowledged_at=? WHERE acknowledged_at IS NULL", [
            at,
          ]).changes,
    );
  countOpenAlerts = () =>
    num(
      this.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM (SELECT acknowledged_at FROM traffic_alerts ORDER BY created_at DESC, id DESC LIMIT 1) WHERE acknowledged_at IS NULL",
      )?.count,
    );

  queryWindowKpis = (sinceMs: number, untilMs: number) => ({
    ...EMPTY_KPI,
    ...this.one<Partial<typeof EMPTY_KPI>>(
      "SELECT COALESCE(SUM(CASE WHEN is_metered=1 THEN upload_bytes+download_bytes ELSE 0 END),0) AS meteredBytes, COALESCE(SUM(CASE WHEN is_metered=1 THEN upload_bytes ELSE 0 END),0) AS meteredUploadBytes, COALESCE(SUM(CASE WHEN is_metered=1 THEN download_bytes ELSE 0 END),0) AS meteredDownloadBytes, COALESCE(SUM(CASE WHEN is_t3=1 AND is_idle=0 THEN upload_bytes+download_bytes ELSE 0 END),0) AS t3ActiveBytes, COALESCE(SUM(CASE WHEN is_t3=1 AND is_idle=1 THEN upload_bytes+download_bytes ELSE 0 END),0) AS t3IdleBytes, COALESCE(SUM(CASE WHEN is_metered=1 AND is_t3=0 THEN upload_bytes+download_bytes ELSE 0 END),0) AS externalMeteredBytes, COALESCE(SUM(upload_bytes+download_bytes),0) AS totalBytes FROM traffic_minute_buckets WHERE minute_ms>=? AND minute_ms<=?",
      [sinceMs, untilMs],
    ),
    ...this.one<{ coldStartCount: number; idleViolationCount: number }>(
      "SELECT COUNT(*) AS coldStartCount, COALESCE(SUM(CASE WHEN is_idle=1 AND whitelisted=0 THEN 1 ELSE 0 END),0) AS idleViolationCount FROM traffic_cold_starts WHERE at>=? AND at<=?",
      [sinceMs, untilMs],
    ),
  });

  // Pre-seed every aligned interval with zeroes before merging SQL aggregates so charts have no missing buckets.
  queryTimeline(sinceMs: number, untilMs: number, bucketMs: number): C.TrafficTimelineBucket[] {
    const start = Math.floor(sinceMs / bucketMs) * bucketMs;
    const end = Math.floor(untilMs / bucketMs) * bucketMs;
    const map = new Map<number, { -readonly [K in keyof C.TrafficTimelineBucket]: number }>();
    for (let ts = start; ts <= end; ts += bucketMs)
      map.set(ts, {
        bucketStartMs: ts,
        t3ActiveBytes: 0,
        externalMeteredBytes: 0,
        t3IdleBytes: 0,
        otherBytes: 0,
        coldStarts: 0,
        idleViolations: 0,
      });
    for (const sql of [
      "SELECT (minute_ms/?)*? AS bucketStart, COALESCE(SUM(CASE WHEN is_t3=1 AND is_idle=0 THEN upload_bytes+download_bytes ELSE 0 END),0) AS t3ActiveBytes, COALESCE(SUM(CASE WHEN is_metered=1 AND is_t3=0 THEN upload_bytes+download_bytes ELSE 0 END),0) AS externalMeteredBytes, COALESCE(SUM(CASE WHEN is_t3=1 AND is_idle=1 THEN upload_bytes+download_bytes ELSE 0 END),0) AS t3IdleBytes, COALESCE(SUM(CASE WHEN is_metered=0 AND is_t3=0 THEN upload_bytes+download_bytes ELSE 0 END),0) AS otherBytes FROM traffic_minute_buckets WHERE minute_ms>=? AND minute_ms<=? GROUP BY bucketStart",
      "SELECT (at/?)*? AS bucketStart, COUNT(*) AS coldStarts, COALESCE(SUM(CASE WHEN is_idle=1 AND whitelisted=0 THEN 1 ELSE 0 END),0) AS idleViolations FROM traffic_cold_starts WHERE at>=? AND at<=? GROUP BY bucketStart",
    ]) {
      for (const { bucketStart, ...vals } of this.all<
        { bucketStart: number } & Record<string, number>
      >(sql, [bucketMs, bucketMs, start, untilMs])) {
        const b = map.get(bucketStart);
        if (b) Object.assign(b, vals);
      }
    }
    return [...map.values()];
  }

  queryTopDomains = (s: number, u: number, limit: number): C.TrafficDomainRow[] =>
    this.all<
      Omit<C.TrafficDomainRow, "metered" | "processes"> & {
        isMetered: number;
        processes: string | null;
      }
    >(
      "SELECT host, proxy, MAX(is_metered) AS isMetered, SUM(upload_bytes) AS uploadBytes, SUM(download_bytes) AS downloadBytes, SUM(upload_bytes+download_bytes) AS totalBytes, SUM(connections) AS connections, GROUP_CONCAT(DISTINCT process) AS processes FROM traffic_minute_buckets WHERE minute_ms>=? AND minute_ms<=? GROUP BY host, proxy ORDER BY totalBytes DESC, connections DESC LIMIT ?",
      [s, u, limit],
    ).map(({ isMetered, processes, ...r }) => ({
      ...r,
      metered: isMetered === 1,
      processes: splitProcs(processes),
    }));

  queryTopProcesses = (s: number, u: number, limit: number): C.TrafficProcessRow[] =>
    this.all<Omit<C.TrafficProcessRow, "isT3" | "metered"> & { isT3: number; isMetered: number }>(
      "SELECT process, MAX(is_t3) AS isT3, proxy, MAX(is_metered) AS isMetered, SUM(upload_bytes) AS uploadBytes, SUM(download_bytes) AS downloadBytes, SUM(upload_bytes+download_bytes) AS totalBytes, SUM(connections) AS connections FROM traffic_minute_buckets WHERE minute_ms>=? AND minute_ms<=? GROUP BY process, proxy ORDER BY totalBytes DESC, connections DESC LIMIT ?",
      [s, u, limit],
    ).map(({ isT3, isMetered, ...r }) => ({ ...r, isT3: isT3 === 1, metered: isMetered === 1 }));

  queryRecentColdStarts = (s: number, limit: number): C.TrafficColdStartRecord[] =>
    this.all<
      Omit<C.TrafficColdStartRecord, "isIdle" | "whitelisted"> & {
        isIdle: number;
        whitelisted: number;
      }
    >(
      "SELECT id, at, provider, reason, thread_id AS threadId, is_idle AS isIdle, whitelisted, duration_ms AS durationMs, detail FROM traffic_cold_starts WHERE at>=? ORDER BY at DESC, id DESC LIMIT ?",
      [s, limit],
    ).map(({ isIdle, whitelisted, ...r }) => ({
      ...r,
      isIdle: isIdle === 1,
      whitelisted: whitelisted === 1,
    }));

  queryRecentAlerts = (limit: number): C.TrafficAlertRecord[] =>
    this.all<
      Omit<C.TrafficAlertRecord, "advice" | "shouldNotify"> & {
        adviceJson: string;
        shouldNotify: number;
      }
    >(
      "SELECT id, created_at AS createdAt, kind, severity, title, summary, root_cause AS rootCause, advice_json AS adviceJson, should_notify AS shouldNotify, notified_at AS notifiedAt, acknowledged_at AS acknowledgedAt, model FROM traffic_alerts ORDER BY created_at DESC, id DESC LIMIT ?",
      [limit],
    ).map(({ adviceJson, shouldNotify, ...r }) => ({
      ...r,
      advice: parseAdvice(adviceJson),
      shouldNotify: shouldNotify === 1,
    }));

  queryRecentMeteredBytes = (s: number) =>
    num(
      this.one<{ total: number }>(
        "SELECT COALESCE(SUM(upload_bytes+download_bytes),0) AS total FROM traffic_minute_buckets WHERE minute_ms>=? AND is_metered=1",
        [s],
      )?.total,
    );

  queryTopDomainSpike(s: number) {
    const r = this.one<{
      host: string;
      proxy: string;
      totalBytes: number;
      processes: string | null;
    }>(
      "SELECT host, proxy, SUM(upload_bytes+download_bytes) AS totalBytes, GROUP_CONCAT(DISTINCT process) AS processes FROM traffic_minute_buckets WHERE minute_ms>=? GROUP BY host, proxy ORDER BY totalBytes DESC LIMIT 1",
      [s],
    );
    return r ? { ...r, processes: splitProcs(r.processes) } : null;
  }

  queryIdleViolationsForThread = (t: string, s: number) =>
    num(
      this.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM traffic_cold_starts WHERE thread_id=? AND at>=? AND is_idle=1 AND whitelisted=0",
        [t, s],
      )?.count,
    );

  pruneOlderThan(cutoffMs: number) {
    for (const [tbl, col] of [
      ["traffic_minute_buckets", "minute_ms"],
      ["traffic_cold_starts", "at"],
      ["traffic_alerts", "created_at"],
    ] as const)
      this.run(`DELETE FROM ${tbl} WHERE ${col} < ?`, [cutoffMs]);
  }
}
