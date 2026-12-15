import * as NodeSqlite from "node:sqlite";
import type {
  TrafficAlertKind,
  TrafficAlertRecord,
  TrafficAlertSeverity,
  TrafficColdStartReason,
  TrafficColdStartRecord,
  TrafficDomainRow,
  TrafficProcessRow,
  TrafficTimelineBucket,
} from "@t3tools/contracts";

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

export interface RecordColdStartInput {
  readonly at: number;
  readonly provider: string;
  readonly reason: TrafficColdStartReason;
  readonly threadId: string | null;
  readonly isIdle: boolean;
  readonly whitelisted: boolean;
  readonly durationMs: number | null;
  readonly detail: string | null;
}

export interface RecordAlertInput {
  readonly createdAt: number;
  readonly kind: TrafficAlertKind;
  readonly severity: TrafficAlertSeverity;
  readonly title: string;
  readonly summary: string;
  readonly rootCause: string | null;
  readonly advice: ReadonlyArray<string>;
  readonly shouldNotify: boolean;
  readonly notifiedAt: number | null;
  readonly model: string | null;
}

export interface TrafficWindowKpiSummary {
  readonly meteredBytes: number;
  readonly meteredUploadBytes: number;
  readonly meteredDownloadBytes: number;
  readonly t3ActiveBytes: number;
  readonly t3IdleBytes: number;
  readonly externalMeteredBytes: number;
  readonly totalBytes: number;
  readonly coldStartCount: number;
  readonly idleViolationCount: number;
}

export interface TrafficDomainSpike {
  readonly host: string;
  readonly proxy: string;
  readonly totalBytes: number;
  readonly processes: ReadonlyArray<string>;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseProcessList(raw: string | null | undefined): Array<string> {
  return (raw ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

function parseAdviceJson(raw: unknown): Array<string> {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

export class TrafficStore {
  private readonly db: NodeSqlite.DatabaseSync;

  constructor(path: string) {
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS traffic_minute_buckets (
        minute_ms INTEGER NOT NULL,
        process TEXT NOT NULL,
        host TEXT NOT NULL,
        proxy TEXT NOT NULL,
        is_t3 INTEGER NOT NULL,
        is_metered INTEGER NOT NULL,
        is_idle INTEGER NOT NULL,
        upload_bytes INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        connections INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (minute_ms, process, host, proxy, is_idle)
      );
      CREATE INDEX IF NOT EXISTS idx_traffic_buckets_minute
        ON traffic_minute_buckets(minute_ms);
      CREATE TABLE IF NOT EXISTS traffic_cold_starts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        provider TEXT NOT NULL,
        reason TEXT NOT NULL,
        thread_id TEXT,
        is_idle INTEGER NOT NULL,
        whitelisted INTEGER NOT NULL,
        duration_ms INTEGER,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_traffic_cold_starts_at
        ON traffic_cold_starts(at);
      CREATE INDEX IF NOT EXISTS idx_traffic_cold_starts_thread
        ON traffic_cold_starts(thread_id, at);
      CREATE TABLE IF NOT EXISTS traffic_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        root_cause TEXT,
        advice_json TEXT NOT NULL,
        should_notify INTEGER NOT NULL DEFAULT 0,
        notified_at INTEGER,
        acknowledged_at INTEGER,
        model TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_traffic_alerts_created
        ON traffic_alerts(created_at);
    `);
  }

  close(): void {
    this.db.close();
  }

  recordTrafficDeltas(entries: ReadonlyArray<TrafficDeltaEntry>): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO traffic_minute_buckets (
        minute_ms, process, host, proxy, is_t3, is_metered, is_idle,
        upload_bytes, download_bytes, connections
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (minute_ms, process, host, proxy, is_idle) DO UPDATE SET
        is_t3 = MAX(is_t3, excluded.is_t3),
        is_metered = MAX(is_metered, excluded.is_metered),
        upload_bytes = upload_bytes + excluded.upload_bytes,
        download_bytes = download_bytes + excluded.download_bytes,
        connections = connections + excluded.connections
    `);
    this.db.exec("BEGIN");
    try {
      for (const entry of entries) {
        stmt.run(
          entry.minuteMs,
          entry.process,
          entry.host,
          entry.proxy,
          entry.isT3 ? 1 : 0,
          entry.isMetered ? 1 : 0,
          entry.isIdle ? 1 : 0,
          entry.uploadBytes,
          entry.downloadBytes,
          entry.connections,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordColdStart(input: RecordColdStartInput): TrafficColdStartRecord {
    const result = this.db
      .prepare(`
        INSERT INTO traffic_cold_starts (
          at, provider, reason, thread_id, is_idle, whitelisted, duration_ms, detail
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.at,
        input.provider,
        input.reason,
        input.threadId,
        input.isIdle ? 1 : 0,
        input.whitelisted ? 1 : 0,
        input.durationMs,
        input.detail,
      );
    const insertedId = Number(result.lastInsertRowid);
    this.db.prepare("DELETE FROM traffic_alerts WHERE id != ?").run(insertedId);
    return { id: insertedId, ...input };
  }

  recordAlert(input: RecordAlertInput): TrafficAlertRecord {
    const result = this.db
      .prepare(`
        INSERT INTO traffic_alerts (
          created_at, kind, severity, title, summary, root_cause,
          advice_json, should_notify, notified_at, acknowledged_at, model
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      `)
      .run(
        input.createdAt,
        input.kind,
        input.severity,
        input.title,
        input.summary,
        input.rootCause,
        JSON.stringify(input.advice),
        input.shouldNotify ? 1 : 0,
        input.notifiedAt,
        input.model,
      );
    const insertedId = Number(result.lastInsertRowid);
    this.db.prepare("DELETE FROM traffic_alerts WHERE id != ?").run(insertedId);
    return {
      id: insertedId,
      ...input,
      advice: [...input.advice],
      acknowledgedAt: null,
    };
  }

  markAlertNotified(alertId: number, notifiedAt: number): void {
    this.db
      .prepare("UPDATE traffic_alerts SET notified_at = ? WHERE id = ?")
      .run(notifiedAt, alertId);
  }

  acknowledgeAlerts(alertId: number | undefined, acknowledgedAt: number): number {
    const result =
      alertId !== undefined
        ? this.db
            .prepare(
              "UPDATE traffic_alerts SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL",
            )
            .run(acknowledgedAt, alertId)
        : this.db
            .prepare("UPDATE traffic_alerts SET acknowledged_at = ? WHERE acknowledged_at IS NULL")
            .run(acknowledgedAt);
    return Number(result.changes);
  }

  countOpenAlerts(): number {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM (
          SELECT acknowledged_at
          FROM traffic_alerts
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        )
        WHERE acknowledged_at IS NULL
      `)
      .get() as Record<string, unknown> | undefined;
    return asNumber(row?.count);
  }

  queryWindowKpis(sinceMs: number, untilMs: number): TrafficWindowKpiSummary {
    const row = this.db
      .prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN is_metered = 1 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS meteredBytes,
          COALESCE(SUM(CASE WHEN is_metered = 1 THEN upload_bytes ELSE 0 END), 0) AS meteredUploadBytes,
          COALESCE(SUM(CASE WHEN is_metered = 1 THEN download_bytes ELSE 0 END), 0) AS meteredDownloadBytes,
          COALESCE(SUM(CASE WHEN is_t3 = 1 AND is_idle = 0 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS t3ActiveBytes,
          COALESCE(SUM(CASE WHEN is_t3 = 1 AND is_idle = 1 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS t3IdleBytes,
          COALESCE(SUM(CASE WHEN is_metered = 1 AND is_t3 = 0 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS externalMeteredBytes,
          COALESCE(SUM(upload_bytes + download_bytes), 0) AS totalBytes
        FROM traffic_minute_buckets
        WHERE minute_ms >= ? AND minute_ms <= ?
      `)
      .get(sinceMs, untilMs) as
      | Omit<TrafficWindowKpiSummary, "coldStartCount" | "idleViolationCount">
      | undefined;

    const coldRow = this.db
      .prepare(`
        SELECT
          COUNT(*) AS coldStartCount,
          COALESCE(SUM(CASE WHEN is_idle = 1 AND whitelisted = 0 THEN 1 ELSE 0 END), 0) AS idleViolationCount
        FROM traffic_cold_starts
        WHERE at >= ? AND at <= ?
      `)
      .get(sinceMs, untilMs) as
      | Pick<TrafficWindowKpiSummary, "coldStartCount" | "idleViolationCount">
      | undefined;

    return {
      meteredBytes: row?.meteredBytes ?? 0,
      meteredUploadBytes: row?.meteredUploadBytes ?? 0,
      meteredDownloadBytes: row?.meteredDownloadBytes ?? 0,
      t3ActiveBytes: row?.t3ActiveBytes ?? 0,
      t3IdleBytes: row?.t3IdleBytes ?? 0,
      externalMeteredBytes: row?.externalMeteredBytes ?? 0,
      totalBytes: row?.totalBytes ?? 0,
      coldStartCount: coldRow?.coldStartCount ?? 0,
      idleViolationCount: coldRow?.idleViolationCount ?? 0,
    };
  }

  queryTimeline(sinceMs: number, untilMs: number, bucketMs: number): Array<TrafficTimelineBucket> {
    const startAligned = Math.floor(sinceMs / bucketMs) * bucketMs;
    const endAligned = Math.floor(untilMs / bucketMs) * bucketMs;
    const map = new Map<
      number,
      { -readonly [K in Exclude<keyof TrafficTimelineBucket, "bucketStartMs">]: number }
    >();

    for (let ts = startAligned; ts <= endAligned; ts += bucketMs) {
      map.set(ts, {
        t3ActiveBytes: 0,
        externalMeteredBytes: 0,
        t3IdleBytes: 0,
        otherBytes: 0,
        coldStarts: 0,
        idleViolations: 0,
      });
    }

    const rows = this.db
      .prepare(`
        SELECT
          (minute_ms / ?) * ? AS bucketStart,
          COALESCE(SUM(CASE WHEN is_t3 = 1 AND is_idle = 0 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS t3ActiveBytes,
          COALESCE(SUM(CASE WHEN is_metered = 1 AND is_t3 = 0 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS externalMeteredBytes,
          COALESCE(SUM(CASE WHEN is_t3 = 1 AND is_idle = 1 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS t3IdleBytes,
          COALESCE(SUM(CASE WHEN is_metered = 0 AND is_t3 = 0 THEN upload_bytes + download_bytes ELSE 0 END), 0) AS otherBytes
        FROM traffic_minute_buckets
        WHERE minute_ms >= ? AND minute_ms <= ?
        GROUP BY bucketStart
      `)
      .all(bucketMs, bucketMs, startAligned, untilMs) as Array<{
      bucketStart: number;
      t3ActiveBytes: number;
      externalMeteredBytes: number;
      t3IdleBytes: number;
      otherBytes: number;
    }>;

    for (const row of rows) {
      const bucket = map.get(row.bucketStart);
      if (bucket) {
        bucket.t3ActiveBytes = row.t3ActiveBytes;
        bucket.externalMeteredBytes = row.externalMeteredBytes;
        bucket.t3IdleBytes = row.t3IdleBytes;
        bucket.otherBytes = row.otherBytes;
      }
    }

    const coldRows = this.db
      .prepare(`
        SELECT
          (at / ?) * ? AS bucketStart,
          COUNT(*) AS coldStarts,
          COALESCE(SUM(CASE WHEN is_idle = 1 AND whitelisted = 0 THEN 1 ELSE 0 END), 0) AS idleViolations
        FROM traffic_cold_starts
        WHERE at >= ? AND at <= ?
        GROUP BY bucketStart
      `)
      .all(bucketMs, bucketMs, startAligned, untilMs) as Array<{
      bucketStart: number;
      coldStarts: number;
      idleViolations: number;
    }>;

    for (const row of coldRows) {
      const bucket = map.get(row.bucketStart);
      if (bucket) {
        bucket.coldStarts = row.coldStarts;
        bucket.idleViolations = row.idleViolations;
      }
    }

    return [...map.entries()].map(([bucketStartMs, bucket]) => ({ bucketStartMs, ...bucket }));
  }

  queryTopDomains(sinceMs: number, untilMs: number, limit: number): Array<TrafficDomainRow> {
    const rows = this.db
      .prepare(`
        SELECT
          host,
          proxy,
          MAX(is_metered) AS isMetered,
          SUM(upload_bytes) AS uploadBytes,
          SUM(download_bytes) AS downloadBytes,
          SUM(upload_bytes + download_bytes) AS totalBytes,
          SUM(connections) AS connections,
          GROUP_CONCAT(DISTINCT process) AS processes
        FROM traffic_minute_buckets
        WHERE minute_ms >= ? AND minute_ms <= ?
        GROUP BY host, proxy
        ORDER BY totalBytes DESC, connections DESC
        LIMIT ?
      `)
      .all(sinceMs, untilMs, limit) as Array<
      Omit<TrafficDomainRow, "metered" | "processes"> & {
        isMetered: number;
        processes: string | null;
      }
    >;

    return rows.map(({ isMetered, processes, ...rest }) => ({
      ...rest,
      metered: isMetered === 1,
      processes: parseProcessList(processes),
    }));
  }

  queryTopProcesses(sinceMs: number, untilMs: number, limit: number): Array<TrafficProcessRow> {
    const rows = this.db
      .prepare(`
        SELECT
          process,
          MAX(is_t3) AS isT3,
          proxy,
          MAX(is_metered) AS isMetered,
          SUM(upload_bytes) AS uploadBytes,
          SUM(download_bytes) AS downloadBytes,
          SUM(upload_bytes + download_bytes) AS totalBytes,
          SUM(connections) AS connections
        FROM traffic_minute_buckets
        WHERE minute_ms >= ? AND minute_ms <= ?
        GROUP BY process, proxy
        ORDER BY totalBytes DESC, connections DESC
        LIMIT ?
      `)
      .all(sinceMs, untilMs, limit) as Array<
      Omit<TrafficProcessRow, "isT3" | "metered"> & { isT3: number; isMetered: number }
    >;

    return rows.map(({ isT3, isMetered, ...rest }) => ({
      ...rest,
      isT3: isT3 === 1,
      metered: isMetered === 1,
    }));
  }

  queryRecentColdStarts(sinceMs: number, limit: number): Array<TrafficColdStartRecord> {
    const rows = this.db
      .prepare(`
        SELECT
          id, at, provider, reason,
          thread_id AS threadId,
          is_idle AS isIdle,
          whitelisted,
          duration_ms AS durationMs,
          detail
        FROM traffic_cold_starts
        WHERE at >= ?
        ORDER BY at DESC, id DESC
        LIMIT ?
      `)
      .all(sinceMs, limit) as Array<
      Omit<TrafficColdStartRecord, "isIdle" | "whitelisted"> & {
        isIdle: number;
        whitelisted: number;
      }
    >;

    return rows.map(({ isIdle, whitelisted, ...rest }) => ({
      ...rest,
      isIdle: isIdle === 1,
      whitelisted: whitelisted === 1,
    }));
  }

  queryRecentAlerts(limit: number): Array<TrafficAlertRecord> {
    const rows = this.db
      .prepare(`
        SELECT
          id,
          created_at AS createdAt,
          kind,
          severity,
          title,
          summary,
          root_cause AS rootCause,
          advice_json AS adviceJson,
          should_notify AS shouldNotify,
          notified_at AS notifiedAt,
          acknowledged_at AS acknowledgedAt,
          model
        FROM traffic_alerts
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `)
      .all(limit) as Array<
      Omit<TrafficAlertRecord, "advice" | "shouldNotify"> & {
        adviceJson: string;
        shouldNotify: number;
      }
    >;

    return rows.map(({ adviceJson, shouldNotify, ...rest }) => ({
      ...rest,
      advice: parseAdviceJson(adviceJson),
      shouldNotify: shouldNotify === 1,
    }));
  }

  queryRecentMeteredBytes(sinceMs: number): number {
    const row = this.db
      .prepare(`
        SELECT COALESCE(SUM(upload_bytes + download_bytes), 0) AS total
        FROM traffic_minute_buckets
        WHERE minute_ms >= ? AND is_metered = 1
      `)
      .get(sinceMs) as { total?: number } | undefined;
    return asNumber(row?.total);
  }

  queryTopDomainSpike(sinceMs: number): TrafficDomainSpike | null {
    const row = this.db
      .prepare(`
        SELECT
          host,
          proxy,
          SUM(upload_bytes + download_bytes) AS totalBytes,
          GROUP_CONCAT(DISTINCT process) AS processes
        FROM traffic_minute_buckets
        WHERE minute_ms >= ?
        GROUP BY host, proxy
        ORDER BY totalBytes DESC
        LIMIT 1
      `)
      .get(sinceMs) as
      | (Omit<TrafficDomainSpike, "processes"> & { processes: string | null })
      | undefined;
    if (!row) return null;
    return {
      host: row.host,
      proxy: row.proxy,
      totalBytes: row.totalBytes,
      processes: parseProcessList(row.processes),
    };
  }

  queryIdleViolationsForThread(threadId: string, sinceMs: number): number {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM traffic_cold_starts
        WHERE thread_id = ? AND at >= ? AND is_idle = 1 AND whitelisted = 0
      `)
      .get(threadId, sinceMs) as Record<string, unknown> | undefined;
    return asNumber(row?.count);
  }

  pruneOlderThan(cutoffMs: number): void {
    this.db.prepare("DELETE FROM traffic_minute_buckets WHERE minute_ms < ?").run(cutoffMs);
    this.db.prepare("DELETE FROM traffic_cold_starts WHERE at < ?").run(cutoffMs);
    this.db.prepare("DELETE FROM traffic_alerts WHERE created_at < ?").run(cutoffMs);
  }
}
