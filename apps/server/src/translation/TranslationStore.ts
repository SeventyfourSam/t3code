import * as NodeSqlite from "node:sqlite";
import type { ThreadTranslationEntry } from "@t3tools/contracts";
import { sourceHash, type TranslationMemory, type TranslationReference } from "./translate.ts";

type Status = ThreadTranslationEntry["status"];
type Delivery = ThreadTranslationEntry["delivery"];

export interface TranslationJob {
  readonly claude_scope: number;
  readonly thread: string;
  readonly id: string;
  readonly role: TranslationReference["role"] | "memory";
  readonly at: number;
  readonly original: string;
  readonly hash: string;
  readonly text: string | null;
  readonly payload: string | null;
  readonly request: string | null;
  readonly command: string | null;
  readonly status: Status;
  readonly delivery: Delivery;
  readonly retry_at: number;
  readonly attempts: number;
  readonly revision: number;
}

export class TranslationStore {
  private readonly database: NodeSqlite.DatabaseSync;

  constructor(path: string) {
    this.database = new NodeSqlite.DatabaseSync(path);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS translation_threads (
        thread TEXT PRIMARY KEY, enabled INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS translation_jobs (
        thread TEXT NOT NULL, id TEXT NOT NULL, role TEXT NOT NULL, at INTEGER NOT NULL,
        original TEXT NOT NULL, hash TEXT NOT NULL, text TEXT, request TEXT, command TEXT UNIQUE,
        status TEXT NOT NULL, delivery TEXT, retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(thread,id)
      );
      CREATE INDEX IF NOT EXISTS translation_queue ON translation_jobs(delivery,status,retry_at);
      CREATE INDEX IF NOT EXISTS translation_context ON translation_jobs(thread,at,id);
      UPDATE translation_jobs SET status='queued',retry_at=0,revision=revision+1 WHERE status='working';
      UPDATE translation_jobs SET retry_at=0,revision=revision+1 WHERE status='retrying';
      UPDATE translation_jobs SET delivery='pending',revision=revision+1 WHERE delivery='dispatching';
    `);
    // Older jobs and summaries can contain other providers, including in mixed threads.
    const columns = this.database.prepare("PRAGMA table_info(translation_jobs)").all();
    if (!columns.some((column) => column.name === "claude_scope")) {
      this.database.exec(
        "ALTER TABLE translation_jobs ADD COLUMN claude_scope INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!columns.some((column) => column.name === "payload")) {
      this.database.exec("ALTER TABLE translation_jobs ADD COLUMN payload TEXT");
    }
    this.database.exec(`
      UPDATE translation_jobs SET status='retrying',retry_at=0,revision=revision+1
      WHERE claude_scope=1 AND delivery IS NULL AND status='failed' AND role IN ('assistant','memory');
      UPDATE translation_jobs SET status='ready',retry_at=0,revision=revision+1
      WHERE delivery IS NULL AND text IS NULL AND status IN ('queued','retrying')
        AND id LIKE 'turn-item:%thinking%';
    `);
  }

  verifyUser(thread: string, id: string) {
    this.database
      .prepare(`
      UPDATE translation_jobs SET claude_scope=1 WHERE thread=? AND role='user' AND claude_scope=0
      AND (id=? OR (delivery='sent' AND json_extract(request,'$.targetId')=?))
    `)
      .run(thread, id, id);
  }

  close() {
    this.database.close();
  }

  threadIds() {
    return this.database
      .prepare("SELECT thread FROM translation_jobs UNION SELECT thread FROM translation_threads")
      .all()
      .map((row) => String(row.thread));
  }

  readIds(thread: string) {
    return this.database
      .prepare(
        "SELECT id FROM translation_jobs WHERE thread=? AND role='assistant' AND delivery IS NULL AND id NOT LIKE 'file:%'",
      )
      .all(thread)
      .map((row) => String(row.id));
  }

  /** Drops read-side observed entries (e.g. pruned reasoning items) without wiping rolling memory. */
  removeItems(thread: string, ids: ReadonlyArray<string>) {
    if (ids.length === 0) return [];
    return this.database
      .prepare(`
        WITH removed(id) AS (SELECT value FROM json_each(?))
        DELETE FROM translation_jobs
        WHERE thread=? AND role<>'memory' AND delivery IS NULL AND id IN (SELECT id FROM removed)
        RETURNING id, command, delivery, NULL AS request
      `)
      .all(JSON.stringify(ids), thread) as unknown as Pick<
      TranslationJob,
      "id" | "command" | "delivery" | "request"
    >[];
  }

  removeHistory(thread: string, ids?: ReadonlyArray<string>) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const returning =
        "RETURNING id, command, delivery, CASE WHEN delivery='pending' THEN request END AS request";
      const removed =
        ids === undefined
          ? this.database
              .prepare(`DELETE FROM translation_jobs WHERE thread=? ${returning}`)
              .all(thread)
          : this.database
              .prepare(`
            WITH removed(id) AS (SELECT value FROM json_each(?)),
            affected(id) AS MATERIALIZED (
              SELECT id FROM translation_jobs WHERE thread=? AND
                (id IN removed OR json_extract(request,'$.targetId') IN removed)
            )
            DELETE FROM translation_jobs WHERE thread=? AND
              (id IN affected OR (role='memory' AND EXISTS (SELECT 1 FROM affected))) ${returning}
          `)
              .all(JSON.stringify(ids), thread, thread);
      if (ids === undefined)
        this.database.prepare("DELETE FROM translation_threads WHERE thread=?").run(thread);
      this.database.exec("COMMIT");
      return removed as unknown as Pick<
        TranslationJob,
        "id" | "command" | "delivery" | "request"
      >[];
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  enabled(thread: string) {
    return (
      this.database.prepare("SELECT enabled FROM translation_threads WHERE thread=?").get(thread)
        ?.enabled !== 0
    );
  }

  setEnabled(thread: string, enabled: boolean) {
    this.database
      .prepare(`
      INSERT INTO translation_threads(thread,enabled) VALUES(?,?)
      ON CONFLICT(thread) DO UPDATE SET enabled=excluded.enabled
    `)
      .run(thread, Number(enabled));
  }

  get(thread: string, id: string) {
    return this.database
      .prepare("SELECT * FROM translation_jobs WHERE thread=? AND id=?")
      .get(thread, id) as TranslationJob | undefined;
  }

  byCommand(command: string) {
    return this.database.prepare("SELECT * FROM translation_jobs WHERE command=?").get(command) as
      | TranslationJob
      | undefined;
  }

  hasPending(thread: string) {
    return (
      this.database
        .prepare(`
      SELECT 1 FROM translation_jobs WHERE thread=? AND claude_scope=1 AND delivery IN ('pending','dispatching') LIMIT 1
    `)
        .get(thread) !== undefined
    );
  }

  enqueue(input: {
    readonly thread: string;
    readonly id: string;
    readonly source: string;
    readonly hash?: string;
    readonly payload?: string | null;
    readonly command: string;
    readonly request: string;
    readonly translate: boolean;
    readonly at: number;
  }) {
    this.database
      .prepare(`
      INSERT INTO translation_jobs(thread,id,role,at,original,hash,text,payload,request,command,status,delivery,claude_scope)
      VALUES(?,?,'user',?,?,?,?,?,?,?,?,'pending',1)
      ON CONFLICT(thread,id) DO UPDATE SET
        original=excluded.original, hash=excluded.hash, at=excluded.at, text=excluded.text,
        payload=excluded.payload, request=excluded.request, command=excluded.command,
        status=excluded.status, delivery='pending', claude_scope=1,
        attempts=0, retry_at=0, revision=translation_jobs.revision+1
      WHERE translation_jobs.status='cancelled' OR translation_jobs.delivery='rejected'
    `)
      .run(
        input.thread,
        input.id,
        input.at,
        input.source,
        input.hash ?? sourceHash(input.source),
        input.translate ? null : input.source,
        input.payload ?? null,
        input.request,
        input.command,
        input.translate ? "queued" : "ready",
      );
    return this.get(input.thread, input.id)!;
  }

  observe(input: {
    readonly thread: string;
    readonly id: string;
    readonly role: TranslationReference["role"];
    readonly original: string;
    readonly hash?: string;
    readonly payload?: string | null;
    readonly at: number;
    readonly translate: boolean;
  }) {
    const result = this.database
      .prepare(`
      INSERT INTO translation_jobs(thread,id,role,at,original,hash,payload,status,claude_scope)
      VALUES(?,?,?,?,?,?,?,?,1)
      ON CONFLICT(thread,id) DO UPDATE SET
        original=excluded.original, hash=excluded.hash, at=excluded.at, status=excluded.status,
        text=NULL, payload=excluded.payload, claude_scope=1, attempts=0, retry_at=0, revision=translation_jobs.revision+1
      WHERE translation_jobs.delivery IS NULL AND (
        translation_jobs.claude_scope=0 OR translation_jobs.hash<>excluded.hash OR
        (excluded.status='queued' AND translation_jobs.status='ready' AND translation_jobs.text IS NULL)
      )
    `)
      .run(
        input.thread,
        input.id,
        input.role,
        input.at,
        input.original,
        input.hash ?? sourceHash(input.original),
        input.payload ?? null,
        input.translate ? "queued" : "ready",
      );
    return result.changes !== 0;
  }

  next(outbound: boolean) {
    if (outbound) {
      return this.database
        .prepare(`
        SELECT job.* FROM translation_jobs job
        WHERE job.delivery='pending' AND job.status IN ('queued','retrying','ready')
          AND NOT EXISTS (
            SELECT 1 FROM translation_jobs p WHERE p.thread=job.thread
            AND p.delivery IN ('pending','dispatching') AND p.rowid<job.rowid
          )
        ORDER BY job.retry_at, job.rowid LIMIT 1
      `)
        .get() as TranslationJob | undefined;
    }
    return this.database
      .prepare(`
      SELECT job.* FROM translation_jobs job
      WHERE job.claude_scope=1 AND job.delivery IS NULL AND job.status IN ('queued','retrying')
        AND (COALESCE((SELECT enabled FROM translation_threads t WHERE t.thread=job.thread),1)=1 OR job.id LIKE 'file:%')
      ORDER BY job.retry_at, job.role='memory', job.id LIKE 'turn-item:%', job.at DESC, job.rowid DESC LIMIT 1
    `)
      .get() as TranslationJob | undefined;
  }

  setWorking(job: TranslationJob) {
    return (
      this.database
        .prepare(`
      UPDATE translation_jobs SET status='working',revision=revision+1
      WHERE thread=? AND id=? AND revision=?
    `)
        .run(job.thread, job.id, job.revision).changes !== 0
    );
  }

  finish(job: TranslationJob, text: string | null, now: number, payload?: string | null) {
    return (
      this.database
        .prepare(`
      UPDATE translation_jobs SET status=?,text=?,payload=CASE WHEN ? IS NOT NULL THEN COALESCE(?,payload) ELSE payload END,retry_at=?,attempts=attempts+?,revision=revision+1
      WHERE thread=? AND id=? AND revision=? AND status='working'
    `)
        .run(
          text !== null ? "ready" : "retrying",
          text,
          text,
          payload ?? null,
          text === null ? now + 1000 : 0,
          text === null ? 1 : 0,
          job.thread,
          job.id,
          job.revision + 1,
        ).changes !== 0
    );
  }

  takeForDelivery(job: TranslationJob) {
    return (
      this.database
        .prepare(`
      UPDATE translation_jobs SET delivery='dispatching',revision=revision+1
      WHERE thread=? AND id=? AND revision=? AND delivery='pending' AND status='ready'
    `)
        .run(job.thread, job.id, job.revision).changes !== 0
    );
  }

  settleDelivery(job: TranslationJob, success: boolean) {
    this.database
      .prepare(`
      UPDATE translation_jobs SET delivery=?,request=CASE WHEN ? THEN request ELSE NULL END,revision=revision+1
      WHERE thread=? AND id=? AND revision=? AND delivery='dispatching'
    `)
      .run(success ? "sent" : "rejected", Number(success), job.thread, job.id, job.revision + 1);
  }

  cancel(thread: string, id: string) {
    return (
      this.database
        .prepare(`
      UPDATE translation_jobs SET status='cancelled',delivery=NULL,request=NULL,payload=NULL,
        retry_at=0,revision=revision+1
      WHERE thread=? AND id=? AND delivery='pending'
    `)
        .run(thread, id).changes !== 0
    );
  }

  retry(thread: string, id: string) {
    return (
      this.database
        .prepare(`
      UPDATE translation_jobs SET status='queued',retry_at=0,revision=revision+1
      WHERE thread=? AND id=? AND delivery IS NULL AND role='assistant' AND status='failed'
    `)
        .run(thread, id).changes !== 0
    );
  }

  context(job: TranslationJob, limit: number, since?: TranslationJob) {
    const rows = this.database
      .prepare(`
      SELECT original,text,role FROM translation_jobs
      WHERE thread=? AND claude_scope=1 AND role<>'memory' AND status<>'cancelled'
      AND id NOT LIKE 'file:%'
      AND (delivery='sent' OR delivery IS NULL)
      AND (at,id)<(?,?) AND (? IS NULL OR (at,id)>(?,?))
      ORDER BY at DESC,id DESC LIMIT ?
    `)
      .all(
        job.thread,
        job.at,
        job.id,
        since?.id ?? null,
        since?.at ?? null,
        since?.id ?? null,
        limit,
      ) as Pick<TranslationJob, "original" | "text" | "role">[];
    return rows
      .reverse()
      .flatMap(({ original, text, role }): TranslationReference[] =>
        role === "memory"
          ? []
          : [{ original, role, ...(text === null ? {} : { translated: text }) }],
      );
  }

  memoryBefore(job: TranslationJob, includePending = false) {
    return this.database
      .prepare(`
      SELECT * FROM translation_jobs WHERE thread=? AND claude_scope=1 AND role='memory'
      AND (at,id)<(?,?) AND (status='ready' OR (? AND status IN ('queued','working','retrying')))
      ORDER BY at DESC,id DESC LIMIT 1
    `)
      .get(job.thread, job.at, job.id, Number(includePending)) as TranslationJob | undefined;
  }

  checkpoint(thread: string) {
    const latest = this.database
      .prepare(`
      SELECT * FROM translation_jobs WHERE thread=? AND claude_scope=1 AND role<>'memory' AND status<>'cancelled'
      AND (delivery IS NULL OR delivery='sent') ORDER BY at DESC,id DESC LIMIT 1
    `)
      .get(thread) as TranslationJob | undefined;
    if (!latest) return;
    const point = { ...latest, id: `~memory:${latest.id}` };
    if (this.context(point, 24, this.memoryBefore(point, true)).length < 24) return;
    this.database
      .prepare(`
      INSERT INTO translation_jobs(thread,id,role,at,original,hash,status,claude_scope)
      VALUES (?,?,'memory',?,'','','queued',1)
      ON CONFLICT(thread,id) DO UPDATE SET claude_scope=1, status='queued', text=NULL, retry_at=0, revision=translation_jobs.revision+1
      WHERE translation_jobs.claude_scope=0
    `)
      .run(thread, point.id, point.at);
  }

  entries(thread: string, ids: ReadonlyArray<string>): ThreadTranslationEntry[] {
    const rows = this.database
      .prepare(`
      WITH requested(id) AS (SELECT value FROM json_each(?))
      SELECT job.*, CASE WHEN delivery='sent' THEN COALESCE(json_extract(request,'$.targetId'),id)
        ELSE id END AS view_id
      FROM translation_jobs job WHERE thread=? AND claude_scope=1 AND role<>'memory' AND (
        id IN (SELECT id FROM requested)
        OR (delivery='sent' AND json_extract(request,'$.targetId') IN (SELECT id FROM requested))
        OR (? AND delivery IN ('pending','dispatching'))
      )
      ORDER BY rowid
    `)
      .all(JSON.stringify(ids), thread, Number(ids.length === 0)) as unknown as Array<
      TranslationJob & { view_id: string }
    >;
    const views = new Map(rows.map((job) => [job.view_id, job]));
    return [...views.values()].map((job) => ({
      id: job.view_id,
      status: job.status === "working" && job.attempts > 0 ? "retrying" : job.status,
      delivery: job.delivery,
      revision: job.revision,
      ...(job.status !== "cancelled" &&
      (job.command !== null ||
        job.view_id.startsWith("file:") ||
        (job.text !== null && job.text !== job.original))
        ? { original: job.original }
        : {}),
      ...(job.text !== null && job.text !== job.original ? { text: job.text } : {}),
      ...(job.status !== "cancelled" && job.payload !== null ? { payload: job.payload } : {}),
      ...(job.status === "retrying" ? { retryAt: job.retry_at } : {}),
    }));
  }
}

export function readTranslationMemory(job: TranslationJob | undefined): TranslationMemory {
  return job?.text ? (JSON.parse(job.text) as TranslationMemory) : { summary: "", terms: [] };
}
