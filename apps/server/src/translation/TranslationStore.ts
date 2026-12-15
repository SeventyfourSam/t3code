/**
 * Synchronous `node:sqlite` queue, cache, and rolling memory store for per-thread translations.
 * Owned by `ThreadTranslation.ts`; persists in `<stateDir>/translations.sqlite3` (WAL mode).
 * Optimistic `revision` CAS guards coordinate concurrent worker claims, retries, and outbound delivery handoffs.
 */
import * as NodeSqlite from "node:sqlite";
import type { ThreadTranslationEntry } from "@t3tools/contracts";
import { sourceHash, type TranslationMemory, type TranslationReference } from "./translate.ts";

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
  readonly status: ThreadTranslationEntry["status"];
  readonly delivery: ThreadTranslationEntry["delivery"];
  readonly retry_at: number;
  readonly attempts: number;
  readonly revision: number;
}

type Removed = Pick<TranslationJob, "id" | "command" | "delivery" | "request">;
type Arg = NodeSqlite.SQLInputValue;

export class TranslationStore {
  private readonly db: NodeSqlite.DatabaseSync;
  constructor(path: string) {
    this.db = new NodeSqlite.DatabaseSync(path);
    // Reset in-flight jobs after crash/restart, backfill added columns, and mark legacy thinking rows ready to skip.
    this.db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS translation_threads (thread TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS translation_jobs (
  thread TEXT NOT NULL, id TEXT NOT NULL, role TEXT NOT NULL, at INTEGER NOT NULL,
  original TEXT NOT NULL, hash TEXT NOT NULL, text TEXT, request TEXT, command TEXT UNIQUE,
  status TEXT NOT NULL, delivery TEXT, retry_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread,id));
CREATE INDEX IF NOT EXISTS translation_queue ON translation_jobs(delivery,status,retry_at);
CREATE INDEX IF NOT EXISTS translation_context ON translation_jobs(thread,at,id);
UPDATE translation_jobs SET status='queued',retry_at=0,revision=revision+1 WHERE status='working';
UPDATE translation_jobs SET retry_at=0,revision=revision+1 WHERE status='retrying';
UPDATE translation_jobs SET delivery='pending',revision=revision+1 WHERE delivery='dispatching';`);
    const cols = new Set(
      this.all<{ name: string }>("PRAGMA table_info(translation_jobs)").map((c) => c.name),
    );
    for (const [col, def] of [
      ["claude_scope", "INTEGER NOT NULL DEFAULT 0"],
      ["payload", "TEXT"],
    ] as const)
      if (!cols.has(col)) this.db.exec(`ALTER TABLE translation_jobs ADD COLUMN ${col} ${def}`);
    this.db.exec(`UPDATE translation_jobs SET status='retrying',retry_at=0,revision=revision+1
  WHERE claude_scope=1 AND delivery IS NULL AND status='failed' AND role IN ('assistant','memory');
UPDATE translation_jobs SET status='ready',retry_at=0,revision=revision+1
  WHERE delivery IS NULL AND text IS NULL AND status IN ('queued','retrying') AND id LIKE 'turn-item:%thinking%';`);
  }

  private run = (sql: string, a: Arg[] = []) => this.db.prepare(sql).run(...a).changes !== 0;
  private one = <T>(sql: string, a: Arg[] = []) => this.db.prepare(sql).get(...a) as T | undefined;
  private all = <T>(sql: string, a: Arg[] = []) => this.db.prepare(sql).all(...a) as unknown as T[];

  close = () => this.db.close();
  verifyUser = (t: string, id: string) =>
    void this.run(
      "UPDATE translation_jobs SET claude_scope=1 WHERE thread=? AND role='user' AND claude_scope=0 AND (id=? OR (delivery='sent' AND json_extract(request,'$.targetId')=?))",
      [t, id, id],
    );
  threadIds = () =>
    this.all<{ thread: string }>(
      "SELECT thread FROM translation_jobs UNION SELECT thread FROM translation_threads",
    ).map((r) => String(r.thread));
  readIds = (t: string) =>
    this.all<{ id: string }>(
      "SELECT id FROM translation_jobs WHERE thread=? AND role='assistant' AND delivery IS NULL AND id NOT LIKE 'file:%'",
      [t],
    ).map((r) => String(r.id));
  enabled = (t: string) =>
    this.one<{ enabled: number }>("SELECT enabled FROM translation_threads WHERE thread=?", [t])
      ?.enabled !== 0;
  setEnabled = (t: string, on: boolean) =>
    void this.run(
      "INSERT INTO translation_threads(thread,enabled) VALUES(?,?) ON CONFLICT(thread) DO UPDATE SET enabled=excluded.enabled",
      [t, Number(on)],
    );
  get = (t: string, id: string) =>
    this.one<TranslationJob>("SELECT * FROM translation_jobs WHERE thread=? AND id=?", [t, id]);
  byCommand = (cmd: string) =>
    this.one<TranslationJob>("SELECT * FROM translation_jobs WHERE command=?", [cmd]);
  hasPending = (t: string) =>
    this.one(
      "SELECT 1 FROM translation_jobs WHERE thread=? AND claude_scope=1 AND delivery IN ('pending','dispatching') LIMIT 1",
      [t],
    ) !== undefined;
  setWorking = (j: TranslationJob) =>
    this.run(
      "UPDATE translation_jobs SET status='working',revision=revision+1 WHERE thread=? AND id=? AND revision=?",
      [j.thread, j.id, j.revision],
    );
  takeForDelivery = (j: TranslationJob) =>
    this.run(
      "UPDATE translation_jobs SET delivery='dispatching',revision=revision+1 WHERE thread=? AND id=? AND revision=? AND delivery='pending' AND status='ready'",
      [j.thread, j.id, j.revision],
    );
  settleDelivery = (j: TranslationJob, ok: boolean) =>
    void this.run(
      "UPDATE translation_jobs SET delivery=?,request=CASE WHEN ? THEN request ELSE NULL END,revision=revision+1 WHERE thread=? AND id=? AND revision=? AND delivery='dispatching'",
      [ok ? "sent" : "rejected", Number(ok), j.thread, j.id, j.revision + 1],
    );
  cancel = (t: string, id: string) =>
    this.run(
      "UPDATE translation_jobs SET status='cancelled',delivery=NULL,request=NULL,payload=NULL,retry_at=0,revision=revision+1 WHERE thread=? AND id=? AND delivery='pending'",
      [t, id],
    );
  retry = (t: string, id: string) =>
    this.run(
      "UPDATE translation_jobs SET status='queued',retry_at=0,revision=revision+1 WHERE thread=? AND id=? AND delivery IS NULL AND role='assistant' AND status='failed'",
      [t, id],
    );
  removeItems = (t: string, ids: ReadonlyArray<string>): Removed[] =>
    ids.length
      ? this.all<Removed>(
          "WITH removed(id) AS (SELECT value FROM json_each(?)) DELETE FROM translation_jobs WHERE thread=? AND role<>'memory' AND delivery IS NULL AND id IN (SELECT id FROM removed) RETURNING id, command, delivery, NULL AS request",
          [JSON.stringify(ids), t],
        )
      : [];

  // Match both direct IDs and `queued-run.edit` targetIds, and drop stale thread memory whenever history shrinks.
  removeHistory(t: string, ids?: ReadonlyArray<string>): Removed[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ret =
        "RETURNING id, command, delivery, CASE WHEN delivery='pending' THEN request END AS request";
      const removed =
        ids === undefined
          ? this.all<Removed>(`DELETE FROM translation_jobs WHERE thread=? ${ret}`, [t])
          : this.all<Removed>(
              `WITH removed(id) AS (SELECT value FROM json_each(?)), affected(id) AS MATERIALIZED (SELECT id FROM translation_jobs WHERE thread=? AND (id IN removed OR json_extract(request,'$.targetId') IN removed)) DELETE FROM translation_jobs WHERE thread=? AND (id IN affected OR (role='memory' AND EXISTS (SELECT 1 FROM affected))) ${ret}`,
              [JSON.stringify(ids), t, t],
            );
      if (ids === undefined) this.run("DELETE FROM translation_threads WHERE thread=?", [t]);
      this.db.exec("COMMIT");
      return removed;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  enqueue(
    t: string,
    id: string,
    src: string,
    cmd: string,
    req: string,
    tr: boolean,
    at: number,
    hash = sourceHash(src),
    payload: string | null = null,
  ) {
    this.run(
      "INSERT INTO translation_jobs(thread,id,role,at,original,hash,text,payload,request,command,status,delivery,claude_scope) VALUES(?,?,'user',?,?,?,?,?,?,?,?,'pending',1) ON CONFLICT(thread,id) DO UPDATE SET original=excluded.original,hash=excluded.hash,at=excluded.at,text=excluded.text,payload=excluded.payload,request=excluded.request,command=excluded.command,status=excluded.status,delivery='pending',claude_scope=1,attempts=0,retry_at=0,revision=translation_jobs.revision+1 WHERE translation_jobs.status='cancelled' OR translation_jobs.delivery='rejected'",
      [t, id, at, src, hash, tr ? null : src, payload, req, cmd, tr ? "queued" : "ready"],
    );
    return this.get(t, id)!;
  }

  observe = (
    t: string,
    id: string,
    orig: string,
    at: number,
    tr: boolean,
    payload: string | null = null,
  ) =>
    this.run(
      "INSERT INTO translation_jobs(thread,id,role,at,original,hash,payload,status,claude_scope) VALUES(?,?,'assistant',?,?,?,?,?,1) ON CONFLICT(thread,id) DO UPDATE SET original=excluded.original,hash=excluded.hash,at=excluded.at,status=excluded.status,text=NULL,payload=excluded.payload,claude_scope=1,attempts=0,retry_at=0,revision=translation_jobs.revision+1 WHERE translation_jobs.delivery IS NULL AND (translation_jobs.claude_scope=0 OR translation_jobs.hash<>excluded.hash OR (excluded.status='queued' AND translation_jobs.status='ready' AND translation_jobs.text IS NULL))",
      [t, id, at, orig, sourceHash(payload ?? orig), payload, tr ? "queued" : "ready"],
    );

  // Outbound delivery strictly serializes per thread by rowid; read jobs prioritize recent prose and allow `file:` when disabled.
  next = (outbound: boolean) =>
    this.one<TranslationJob>(
      outbound
        ? "SELECT job.* FROM translation_jobs job WHERE job.delivery='pending' AND job.status IN ('queued','retrying','ready') AND NOT EXISTS (SELECT 1 FROM translation_jobs p WHERE p.thread=job.thread AND p.delivery IN ('pending','dispatching') AND p.rowid<job.rowid) ORDER BY job.retry_at, job.rowid LIMIT 1"
        : "SELECT job.* FROM translation_jobs job WHERE job.claude_scope=1 AND job.delivery IS NULL AND job.status IN ('queued','retrying') AND (COALESCE((SELECT enabled FROM translation_threads t WHERE t.thread=job.thread),1)=1 OR job.id LIKE 'file:%') ORDER BY job.retry_at, job.role='memory', job.id LIKE 'turn-item:%', job.at DESC, job.rowid DESC LIMIT 1",
    );

  finish = (j: TranslationJob, text: string | null, now: number, payload?: string | null) =>
    this.run(
      "UPDATE translation_jobs SET status=?,text=?,payload=CASE WHEN ? IS NOT NULL THEN COALESCE(?,payload) ELSE payload END,retry_at=?,attempts=attempts+?,revision=revision+1 WHERE thread=? AND id=? AND revision=? AND status='working'",
      [
        text !== null ? "ready" : "retrying",
        text,
        text,
        payload ?? null,
        text !== null ? 0 : now + 1000,
        text !== null ? 0 : 1,
        j.thread,
        j.id,
        j.revision + 1,
      ],
    );

  context = (j: TranslationJob, limit: number, since?: TranslationJob): TranslationReference[] =>
    this.all<Pick<TranslationJob, "original" | "text" | "role">>(
      "SELECT original,text,role FROM translation_jobs WHERE thread=? AND claude_scope=1 AND role<>'memory' AND status<>'cancelled' AND id NOT LIKE 'file:%' AND (delivery='sent' OR delivery IS NULL) AND (at,id)<(?,?) AND (? IS NULL OR (at,id)>(?,?)) ORDER BY at DESC,id DESC LIMIT ?",
      [j.thread, j.at, j.id, since?.id ?? null, since?.at ?? null, since?.id ?? null, limit],
    )
      .reverse()
      .map(({ original, text, role }) => ({
        original,
        role: role as TranslationReference["role"],
        ...(text === null ? {} : { translated: text }),
      }));

  memoryBefore = (j: TranslationJob, includePending = false) =>
    this.one<TranslationJob>(
      "SELECT * FROM translation_jobs WHERE thread=? AND claude_scope=1 AND role='memory' AND (at,id)<(?,?) AND (status='ready' OR (? AND status IN ('queued','working','retrying'))) ORDER BY at DESC,id DESC LIMIT 1",
      [j.thread, j.at, j.id, Number(includePending)],
    );

  // Synthetic `~memory:<id>` sorts after normal IDs at the same timestamp once 24+ messages accumulate since the last checkpoint.
  checkpoint(t: string) {
    const latest = this.one<TranslationJob>(
      "SELECT * FROM translation_jobs WHERE thread=? AND claude_scope=1 AND role<>'memory' AND status<>'cancelled' AND (delivery IS NULL OR delivery='sent') ORDER BY at DESC,id DESC LIMIT 1",
      [t],
    );
    if (!latest) return;
    const point = { ...latest, id: `~memory:${latest.id}` };
    if (this.context(point, 24, this.memoryBefore(point, true)).length < 24) return;
    this.run(
      "INSERT INTO translation_jobs(thread,id,role,at,original,hash,status,claude_scope) VALUES (?,?,'memory',?,'','','queued',1) ON CONFLICT(thread,id) DO UPDATE SET claude_scope=1,status='queued',text=NULL,retry_at=0,revision=translation_jobs.revision+1 WHERE translation_jobs.claude_scope=0",
      [t, point.id, point.at],
    );
  }

  // Sent `queued-run.edit` rows project onto `request.targetId` so clients see translated text under the target message ID.
  entries(t: string, ids: ReadonlyArray<string>): ThreadTranslationEntry[] {
    const rows = this.all<TranslationJob & { view_id: string }>(
      "WITH requested(id) AS (SELECT value FROM json_each(?)) SELECT job.*, CASE WHEN delivery='sent' THEN COALESCE(json_extract(request,'$.targetId'),id) ELSE id END AS view_id FROM translation_jobs job WHERE thread=? AND claude_scope=1 AND role<>'memory' AND (id IN (SELECT id FROM requested) OR (delivery='sent' AND json_extract(request,'$.targetId') IN (SELECT id FROM requested)) OR (? AND delivery IN ('pending','dispatching'))) ORDER BY rowid",
      [JSON.stringify(ids), t, Number(ids.length === 0)],
    );
    return [...new Map(rows.map((j) => [j.view_id, j])).values()].map((j) => {
      const [tr, on] = [j.text !== null && j.text !== j.original, j.status !== "cancelled"];
      return {
        id: j.view_id,
        status: j.status === "working" && j.attempts > 0 ? "retrying" : j.status,
        delivery: j.delivery,
        revision: j.revision,
        ...(on && (j.command !== null || j.view_id.startsWith("file:") || tr)
          ? { original: j.original }
          : {}),
        ...(tr ? { text: j.text! } : {}),
        ...(on && j.payload !== null ? { payload: j.payload } : {}),
        ...(j.status === "retrying" ? { retryAt: j.retry_at } : {}),
      };
    });
  }
}

export const readTranslationMemory = (job: TranslationJob | undefined): TranslationMemory =>
  job?.text ? (JSON.parse(job.text) as TranslationMemory) : { summary: "", terms: [] };
