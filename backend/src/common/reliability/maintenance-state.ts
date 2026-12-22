/**
 * Durable maintenance/load-shed state access layer.
 *
 * Postgres (`MaintenanceState` singleton row) is the source of truth.
 * Redis holds a copy that is only read when Postgres does not answer.
 *
 * Mode taxonomy (extends load-shed):
 *   - normal     : full traffic, no degradation.
 *   - reduced    : non-critical admin reports + analytics paths shed.
 *   - emergency  : checkout mutations + non-critical admin paths shed.
 *   - maintenance: scheduled downtime; survives Redis loss and process restart
 *                  until an ops user explicitly switches back to normal/reduced/
 *                  emergency. Behaviour depends on the phase below.
 *
 * Maintenance phases (only meaningful when mode === 'maintenance'):
 *   - pending : 2-minute warning window. Storefront still responds (with a
 *               banner), payment-in-flight jobs continue, new mutations are
 *               blocked just like emergency mode. A delayed activation job
 *               flips this to 'active' after the queue + payment drain
 *               completes.
 *   - active  : full maintenance. Nginx serves the static maintenance page
 *               for every non-ops, non-health, non-webhook route via the
 *               internal `/maintenance-check` auth_request.
 *
 * A 5-second in-process memo keeps hot-path reads (load-shed guard, rate
 * limits, maintenance check) free of network calls in steady state.
 */

import type { FastifyRequest } from 'fastify';
import pino from 'pino';

const log = pino({ name: 'maintenance-state', enabled: process.env.NODE_ENV !== 'test' });

export const LOAD_SHED_MODES = ['normal', 'reduced', 'emergency', 'maintenance'] as const;
export type LoadShedModeWithMaintenance = (typeof LOAD_SHED_MODES)[number];

export const MAINTENANCE_PHASES = ['pending', 'active'] as const;
export type MaintenancePhase = (typeof MAINTENANCE_PHASES)[number];

export const MAINTENANCE_STATE_REDIS_KEY = 'ops:maintenance:state';
export const MAINTENANCE_STATE_SINGLETON_KEY = 'singleton';

/**
 * Default warning window before maintenance becomes active. Operators get
 * exactly this long after `setMode('maintenance')` for the storefront banner
 * to surface to logged-in users before Nginx starts serving the
 * maintenance page.
 */
export const DEFAULT_MAINTENANCE_PENDING_WINDOW_MS = 2 * 60 * 1000;

/**
 * Grace window applied on top of `pendingUntil` before the read path will
 * self-heal a stuck `pending` state by auto-promoting it to `active`.
 *
 * The healthy path is: worker picks up the `maintenance-activation` BullMQ
 * job exactly at `pendingUntil`, drains the queues + payments, and writes
 * `phase = 'active'`. The drain has its own timeouts
 * (`RESTART_QUEUE_DRAIN_TIMEOUT_MS` + `RESTART_PAYMENT_DRAIN_TIMEOUT_MS`,
 * worst case 1 min queue + 5 min payments = 6 min), so within ~6.5 min of
 * `pendingUntil` the worker will have written `active` itself.
 *
 * The fallback fires only if the worker is unhealthy: image not rebuilt
 * after pulling the maintenance code, worker container in a crash loop,
 * BullMQ Redis lost the job, or the operator hand-edited the row. After
 * `pendingUntil + GRACE`, every read of the state auto-promotes it to
 * `active` and persists the new row, so Nginx + the API guard can finally
 * start blocking traffic. This is the "system cannot get stuck in pending"
 * contract that the design promises to ops.
 *
 * The grace must be larger than the worst-case healthy drain so we don't
 * race the worker, but small enough that a misbehaving worker doesn't keep
 * the storefront accessible for an unbounded time. 7 min covers the worst
 * case (6 min: 60s queue drain + 5 min payment drain) plus a ~1 min cushion
 * for Redis hiccups and BullMQ delayed-job polling jitter. Override via
 * `MAINTENANCE_ACTIVATION_GRACE_MS` env var if your tenant runs custom
 * drain timeouts.
 */
export const DEFAULT_MAINTENANCE_ACTIVATION_GRACE_MS = 7 * 60 * 1000;

/**
 * Resolves the activation grace from the env var or falls back to the
 * default. Called per-read so config changes don't require a restart.
 */
export function resolveMaintenanceActivationGraceMs(): number {
  const raw = process.env['MAINTENANCE_ACTIVATION_GRACE_MS'];
  if (!raw) return DEFAULT_MAINTENANCE_ACTIVATION_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_MAINTENANCE_ACTIVATION_GRACE_MS;
  }
  return parsed;
}

/**
 * Short grace (ms) past `pendingUntil` before the BullMQ-aware fast-promote
 * path will start asking the queue whether the activation job exists.
 *
 * The activation job is enqueued with `delay = DEFAULT_MAINTENANCE_PENDING_WINDOW_MS`,
 * so the worker picks it up AT `pendingUntil`. We give the worker a small
 * head-start before deciding it's missing — a healthy worker that's just
 * about to flip the state should not be raced. 15 seconds covers:
 *
 *   - BullMQ delayed-job polling jitter (~5 s)
 *   - Worker handler startup time (~1 s)
 *   - The worker's instant-drain code path when there's no in-flight work
 *     (typically <1 s)
 *   - ~8 s of slack for clock skew / network latency
 *
 * Past this short grace, if the BullMQ verifier reports the activation job
 * is missing (never enqueued, evicted from Redis, or completed without
 * flipping state), we promote immediately instead of waiting the full
 * `MAINTENANCE_ACTIVATION_GRACE_MS` (7 min default). This eliminates the
 * "9-minute total" stuck-pending experience operators were hitting when the
 * worker layer was misbehaving — before this fix, the only safety net was
 * the long grace which is conservatively sized for worst-case healthy
 * drains (60 s queue + 300 s payment + buffer).
 *
 * If the verifier reports the job DOES exist (delayed/active/completed),
 * the read path respects the long grace so it does not race a healthy
 * worker mid-drain.
 *
 * Override via `MAINTENANCE_FAST_PROMOTE_GRACE_MS` for unusual setups.
 */
export const DEFAULT_MAINTENANCE_FAST_PROMOTE_GRACE_MS = 15 * 1000;

/**
 * Resolves the fast-promote grace from the env var or falls back to the
 * default. Called per-read so config changes don't require a restart.
 */
export function resolveMaintenanceFastPromoteGraceMs(): number {
  const raw = process.env['MAINTENANCE_FAST_PROMOTE_GRACE_MS'];
  if (!raw) return DEFAULT_MAINTENANCE_FAST_PROMOTE_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_MAINTENANCE_FAST_PROMOTE_GRACE_MS;
  }
  return parsed;
}

/**
 * Result of probing BullMQ for the maintenance-activation job during a
 * stuck-pending read.
 *
 *   'present' — Job is in delayed/active/completed for the current window.
 *               Worker is healthy and on it; do NOT promote.
 *   'missing' — No such job exists. Worker layer is broken (enqueue failed,
 *               Redis evicted the job, worker is on a stale image without
 *               the handler). Promote immediately.
 *   'unknown' — Could not probe (Redis unreachable, callback not wired).
 *               Fall back to the long grace.
 */
export type ActivationJobStatus = 'present' | 'missing' | 'unknown';

/**
 * Callback the read path uses to ask whether the maintenance-activation
 * job exists in BullMQ for the current pending window. Optional — when not
 * provided, the read path uses long-grace behavior only (legacy semantics).
 *
 * Implementations should be cheap and FAST-FAILING: a missing/unreachable
 * Redis must not block a request. Callers should set a tight internal
 * timeout (~500 ms) and return 'unknown' on any failure.
 *
 * The `currentRecord` is the latest MaintenanceState row (so the callback
 * can correlate against `setAt` if it scans recent jobs by timestamp).
 */
export type VerifyActivationJobExists = (
  currentRecord: MaintenanceStateRecord
) => Promise<ActivationJobStatus>;

export interface MaintenanceStateRecord {
  mode: LoadShedModeWithMaintenance;
  phase: MaintenancePhase | null;
  /** ISO-8601 — when phase 'pending' is scheduled to flip to 'active' (after drain). */
  pendingUntil: string | null;
  /** ISO-8601 — when phase actually became 'active'. */
  activatedAt: string | null;
  reason: string | null;
  setByOpsUserId: string | null;
  /** ISO-8601 — when this state row was last written. */
  setAt: string;
  updatedAt: string;
}

const DEFAULT_STATE: MaintenanceStateRecord = {
  mode: 'normal',
  phase: null,
  pendingUntil: null,
  activatedAt: null,
  reason: null,
  setByOpsUserId: null,
  setAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString()
};

/**
 * Minimal Prisma shape we need — typed locally so this module does not depend
 * on `@prisma/client` directly (keeps it tree-shakeable for tests that mock
 * the registry without spinning up Prisma).
 */
export interface MaintenanceStatePrismaLike {
  maintenanceState: {
    findUnique: (args: { where: { singletonKey: string } }) => Promise<{
      mode: string;
      phase: string | null;
      pendingUntil: Date | null;
      activatedAt: Date | null;
      reason: string | null;
      setByOpsUserId: string | null;
      setAt: Date;
      updatedAt: Date;
    } | null>;
    upsert: (args: {
      where: { singletonKey: string };
      create: {
        singletonKey: string;
        mode: string;
        phase: string | null;
        pendingUntil: Date | null;
        activatedAt: Date | null;
        reason: string | null;
        setByOpsUserId: string | null;
        setAt: Date;
      };
      update: {
        mode: string;
        phase: string | null;
        pendingUntil: Date | null;
        activatedAt: Date | null;
        reason: string | null;
        setByOpsUserId: string | null;
        setAt: Date;
      };
    }) => Promise<unknown>;
    updateMany: (args: {
      where: { singletonKey: string; mode: string; phase: string | null; setAt: Date };
      data: {
        mode: string;
        phase: string | null;
        pendingUntil: Date | null;
        activatedAt: Date | null;
        reason: string | null;
        setByOpsUserId: string | null;
        setAt: Date;
      };
    }) => Promise<{ count: number }>;
  };
}

/**
 * Minimal Redis surface needed by the maintenance state helpers. Typed as
 * `(...args: any[])` for `set` so the same interface is satisfied by both
 * `ioredis` (variadic `EX`/`PX` etc.) and `node-redis` (single options
 * object), without forcing every call site to pick a particular client.
 */
export interface MaintenanceStateRedisLike {
  get: (key: string) => Promise<string | null>;
  // 
  set: (key: string, value: string, ...args: any[]) => Promise<unknown>;
  del?: (key: string) => Promise<unknown>;
}

interface ProcessCache {
  value: MaintenanceStateRecord;
  storedAt: number;
}

const PROCESS_CACHE_TTL_MS = 5_000;
let processCache: ProcessCache | null = null;
/** Last state read from or written to Postgres by this process. Never expires. */
let lastDurableState: MaintenanceStateRecord | null = null;
/** Concurrent readers share one Postgres read instead of queueing one each. */
let inFlightRead: Promise<MaintenanceStateRecord> | null = null;

/**
 * The Redis copy is only read when Postgres cannot answer, so it has to outlive an
 * outage. It is rewritten after every successful Postgres read.
 */
const FALLBACK_CACHE_TTL_SECONDS = 24 * 60 * 60;

/** A Postgres that hangs must not hang every request behind the guard. */
const DURABLE_READ_TIMEOUT_MS = 2_000;

function isMode(value: unknown): value is LoadShedModeWithMaintenance {
  return typeof value === 'string' && (LOAD_SHED_MODES as readonly string[]).includes(value);
}

function isPhase(value: unknown): value is MaintenancePhase {
  return typeof value === 'string' && (MAINTENANCE_PHASES as readonly string[]).includes(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates/normalizes a raw object into a `MaintenanceStateRecord`. Returns
 * `null` if the input is malformed (caller falls back to DB or defaults).
 */
export function parseMaintenanceStateRecord(input: unknown): MaintenanceStateRecord | null {
  if (!isPlainObject(input)) return null;
  if (!isMode(input.mode)) return null;
  const phase = input.phase === null || input.phase === undefined ? null : isPhase(input.phase) ? input.phase : null;
  const stringOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : v === null ? null : null);
  const requiredIso = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const setAt = requiredIso(input.setAt);
  const updatedAt = requiredIso(input.updatedAt);
  if (!setAt || !updatedAt) return null;
  return {
    mode: input.mode,
    phase,
    pendingUntil: stringOrNull(input.pendingUntil),
    activatedAt: stringOrNull(input.activatedAt),
    reason: stringOrNull(input.reason),
    setByOpsUserId: stringOrNull(input.setByOpsUserId),
    setAt,
    updatedAt
  };
}

function rowToRecord(row: {
  mode: string;
  phase: string | null;
  pendingUntil: Date | null;
  activatedAt: Date | null;
  reason: string | null;
  setByOpsUserId: string | null;
  setAt: Date;
  updatedAt: Date;
}): MaintenanceStateRecord {
  return {
    mode: isMode(row.mode) ? row.mode : 'normal',
    phase: row.phase && isPhase(row.phase) ? row.phase : null,
    pendingUntil: row.pendingUntil ? row.pendingUntil.toISOString() : null,
    activatedAt: row.activatedAt ? row.activatedAt.toISOString() : null,
    reason: row.reason,
    setByOpsUserId: row.setByOpsUserId,
    setAt: row.setAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

async function readCache(redis: MaintenanceStateRedisLike | null): Promise<MaintenanceStateRecord | null> {
  if (!redis) return null;
  try {
    const raw = await redis.get(MAINTENANCE_STATE_REDIS_KEY);
    if (!raw) return null;
    return parseMaintenanceStateRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeCache(redis: MaintenanceStateRedisLike | null, record: MaintenanceStateRecord): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(MAINTENANCE_STATE_REDIS_KEY, JSON.stringify(record), 'EX', FALLBACK_CACHE_TTL_SECONDS);
  } catch {
    // Redis is a soft cache; failures must not break the write — Postgres
    // is already updated by the time we get here.
  }
}

/**
 * Force the in-process memo to be discarded on the next read. Used after
 * tests, after explicit writes from the same process, and in worker boot
 * paths to ensure the next guard read sees the fresh DB value.
 */
export function invalidateMaintenanceProcessCache(): void {
  processCache = null;
}

/** Test hook: forget everything this process has seen. */
export function resetMaintenanceStateForTests(): void {
  processCache = null;
  lastDurableState = null;
  inFlightRead = null;
}

/** Job id of the cutover job that belongs to the pending window opened at `setAt`. */
export function buildMaintenanceActivationJobId(setAtIso: string): string {
  return `maintenance-activation-${Date.parse(setAtIso)}`;
}

/** Marks an 'emergency' row as the temporary shed of a scheduled restart. */
const RESTART_SHED_MARKER = /\[restart-shed job=([\w-]+) restore=(normal|reduced)\]$/;

export function buildRestartShedReason(jobId: string, restoreMode: 'normal' | 'reduced'): string {
  return `Checkout paused while the services restart; returns to ${restoreMode} by itself [restart-shed job=${jobId} restore=${restoreMode}]`;
}

/** The restart that owns this state, or null when it was set by anything else. */
export function parseRestartShed(
  record: Pick<MaintenanceStateRecord, 'mode' | 'reason'>
): { jobId: string; restoreMode: 'normal' | 'reduced' } | null {
  if (record.mode !== 'emergency') return null;
  const match = RESTART_SHED_MARKER.exec(record.reason ?? '');
  return match?.[1] && match[2] ? { jobId: match[1], restoreMode: match[2] as 'normal' | 'reduced' } : null;
}

/** The state a restart shed gives way to. */
export function buildRestoredState(
  restoreMode: 'normal' | 'reduced',
  nowMs: number
): MaintenanceStateRecord {
  const nowIso = new Date(nowMs).toISOString();
  return {
    mode: restoreMode,
    phase: null,
    pendingUntil: null,
    activatedAt: null,
    reason: 'Restored after a scheduled restart',
    setByOpsUserId: null,
    setAt: nowIso,
    updatedAt: nowIso
  };
}

/**
 * Ends a restart shed whose deadline (`pendingUntil`) has passed. The restart job
 * lifts it itself; this covers the job dying before it could, so a failed restart
 * can never leave checkout blocked.
 */
export function maybeExpireRestartShed(record: MaintenanceStateRecord, nowMs: number): MaintenanceStateRecord {
  const shed = parseRestartShed(record);
  if (!shed || !record.pendingUntil) return record;
  const deadlineMs = Date.parse(record.pendingUntil);
  if (!Number.isFinite(deadlineMs) || nowMs < deadlineMs) return record;
  return buildRestoredState(shed.restoreMode, nowMs);
}

/**
 * Returns the same record with `phase` promoted to `active` if the state is
 * a stuck `pending` past its grace window. Pure / no side effects — callers
 * decide whether to persist the change. Exposed for tests and the read path.
 */
export function maybePromoteOverduePending(
  record: MaintenanceStateRecord,
  nowMs: number,
  graceMs: number = DEFAULT_MAINTENANCE_ACTIVATION_GRACE_MS
): MaintenanceStateRecord {
  if (record.mode !== 'maintenance') return record;
  if (record.phase !== 'pending') return record;
  if (!record.pendingUntil) return record;
  const pendingUntilMs = Date.parse(record.pendingUntil);
  if (!Number.isFinite(pendingUntilMs)) return record;
  if (nowMs < pendingUntilMs + graceMs) return record;
  const promotedAtIso = new Date(nowMs).toISOString();
  return {
    ...record,
    phase: 'active',
    activatedAt: record.activatedAt ?? promotedAtIso,
    setAt: promotedAtIso,
    updatedAt: promotedAtIso
  };
}

/**
 * Pure helper for the BullMQ-aware fast-promote path. Returns a record
 * with `phase` flipped to `active` IFF:
 *
 *   1. We are past `pendingUntil + fastPromoteGraceMs` (worker had a clear
 *      shot at picking the job up and didn't), AND
 *   2. The verifier reports the activation job is `'missing'` from BullMQ.
 *
 * If the verifier returns `'present'` (worker is healthy and on it) or
 * `'unknown'` (couldn't probe — Redis unreachable, no verifier wired), this
 * helper returns the record unchanged. Callers should then fall through to
 * `maybePromoteOverduePending` for the long-grace fallback.
 *
 * Side-effect-free. Caller decides whether to persist.
 */
export function maybeFastPromotePending(
  record: MaintenanceStateRecord,
  nowMs: number,
  verifierStatus: ActivationJobStatus,
  fastPromoteGraceMs: number = DEFAULT_MAINTENANCE_FAST_PROMOTE_GRACE_MS
): MaintenanceStateRecord {
  if (record.mode !== 'maintenance') return record;
  if (record.phase !== 'pending') return record;
  if (!record.pendingUntil) return record;
  if (verifierStatus !== 'missing') return record;
  const pendingUntilMs = Date.parse(record.pendingUntil);
  if (!Number.isFinite(pendingUntilMs)) return record;
  if (nowMs < pendingUntilMs + fastPromoteGraceMs) return record;
  const promotedAtIso = new Date(nowMs).toISOString();
  return {
    ...record,
    phase: 'active',
    activatedAt: record.activatedAt ?? promotedAtIso,
    setAt: promotedAtIso,
    updatedAt: promotedAtIso
  };
}

/**
 * Reads the durable state. Resolution order:
 *   1. In-process memo (5s TTL) — keeps load-shed guard's hot path off the
 *      network in steady state.
 *   2. Postgres `MaintenanceState` singleton row: the source of truth. No row
 *      means 'normal', returned without writing to DB (avoids creating rows
 *      from health-check probes).
 *   3. Only if Postgres does not answer: the newest of the Redis copy and what
 *      this process last read from Postgres. A database hiccup therefore never
 *      ends a maintenance window, and a stale Redis copy never outranks a row.
 *
 * After resolving the record, applies self-heals: an expired restart shed is
 * lifted, and a stuck `pending` state is promoted to `active` in two layers:
 *
 *   FAST-PROMOTE (post-2026-05-26): If the optional `verifyActivationJob`
 *     callback is wired and reports the BullMQ job is `'missing'` past a
 *     short ~15 s grace, promote immediately. This catches the common
 *     failure modes (queue plugin failed at boot → silent skip;
 *     worker on a stale image without the handler; BullMQ evicted the
 *     delayed job) without making operators wait the full 7-min grace.
 *
 *   LONG-GRACE FALLBACK: If the fast-promote path doesn't fire (verifier
 *     unwired, Redis unreachable, or job is genuinely `'present'` in
 *     BullMQ and the worker is mid-drain), the original
 *     `pendingUntil + DEFAULT_MAINTENANCE_ACTIVATION_GRACE_MS` (7 min)
 *     fallback still applies. This preserves the "system cannot get stuck
 *     in pending" contract even if BullMQ is itself unreachable.
 *
 * Heals are persisted to Postgres, then Redis, so readers across the cluster
 * agree. If Postgres refuses the write, only this process keeps the healed
 * state; the next successful read decides again.
 */
export async function readMaintenanceState(opts: {
  prisma: MaintenanceStatePrismaLike;
  redis: MaintenanceStateRedisLike | null;
  now?: () => number;
  activationGraceMs?: number;
  /**
   * Optional fast-promote grace override (ms past `pendingUntil` before
   * asking the BullMQ verifier). Defaults to `MAINTENANCE_FAST_PROMOTE_GRACE_MS`
   * env var or ~15 s.
   */
  fastPromoteGraceMs?: number;
  /**
   * Optional BullMQ probe — when provided and the state is stuck past
   * `fastPromoteGraceMs`, the read path asks whether the activation job
   * exists in delayed/active/completed. A `'missing'` result triggers
   * immediate promotion. `'unknown'` or `'present'` falls through to the
   * long-grace fallback. Callers (load-shed guard, /maintenance/* routes)
   * are responsible for short-timeout-wrapping this callback so a slow
   * Redis cannot block the hot path.
   */
  verifyActivationJob?: VerifyActivationJobExists;
}): Promise<MaintenanceStateRecord> {
  const now = opts.now ? opts.now() : Date.now();
  const graceMs = opts.activationGraceMs ?? resolveMaintenanceActivationGraceMs();
  const fastPromoteGraceMs = opts.fastPromoteGraceMs ?? resolveMaintenanceFastPromoteGraceMs();

  /**
   * Pure (side-effect-free) self-heal: applies the BullMQ-aware fast-promote
   * first, falling back to the long-grace check. Returns either the
   * original record (no promotion warranted) or a new record with
   * `phase: 'active'`. Persistence is the caller's responsibility — keeping
   * this pure lets the surrounding branches share ONE write path.
   */
  const applySelfHeal = async (record: MaintenanceStateRecord): Promise<MaintenanceStateRecord> => {
    if (
      opts.verifyActivationJob &&
      record.mode === 'maintenance' &&
      record.phase === 'pending' &&
      record.pendingUntil
    ) {
      const pendingUntilMs = Date.parse(record.pendingUntil);
      if (Number.isFinite(pendingUntilMs) && now >= pendingUntilMs + fastPromoteGraceMs) {
        let status: ActivationJobStatus = 'unknown';
        try {
          status = await opts.verifyActivationJob(record);
        } catch {
          status = 'unknown';
        }
        const fastHealed = maybeFastPromotePending(record, now, status, fastPromoteGraceMs);
        if (fastHealed !== record) {
          return fastHealed;
        }
        // 'present' or 'unknown' — fall through to long-grace check.
      }
    }
    return maybeExpireRestartShed(maybePromoteOverduePending(record, now, graceMs), now);
  };

  const persistHealed = async (
    from: MaintenanceStateRecord,
    healed: MaintenanceStateRecord
  ): Promise<MaintenanceStateRecord> => {
    try {
      const saved = await transitionMaintenanceState({
        prisma: opts.prisma,
        redis: opts.redis,
        from,
        to: healed,
        now: () => now
      });
      if (saved) return saved;
      // Somebody changed the state since it was read; theirs stands.
      const newer = await readDurableState(opts.prisma, opts.redis);
      processCache = { value: newer, storedAt: now };
      return newer;
    } catch (error) {
      // Not written to Redis either: a copy that Postgres never accepted must not
      // reach other replicas.
      log.error(
        { error: errorText(error), mode: healed.mode, phase: healed.phase },
        'Maintenance state self-heal could not be saved; applying it in this process only'
      );
    }
    processCache = { value: healed, storedAt: now };
    return healed;
  };

  if (processCache && now - processCache.storedAt < PROCESS_CACHE_TTL_MS) {
    const memo = processCache.value;
    if ((await applySelfHeal(memo)) === memo) {
      return memo;
    }
    // A heal is due. Decide it on a fresh read, never on the memo: an operator may
    // have left maintenance on another replica in the last few seconds.
  }

  const current = await readDurableState(opts.prisma, opts.redis);
  const healed = await applySelfHeal(current);
  if (healed !== current) {
    return persistHealed(current, healed);
  }
  processCache = { value: current, storedAt: now };
  return current;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function readDurableState(
  prisma: MaintenanceStatePrismaLike,
  redis: MaintenanceStateRedisLike | null
): Promise<MaintenanceStateRecord> {
  inFlightRead ??= resolveDurableState(prisma, redis).finally(() => {
    inFlightRead = null;
  });
  return inFlightRead;
}

async function resolveDurableState(
  prisma: MaintenanceStatePrismaLike,
  redis: MaintenanceStateRedisLike | null
): Promise<MaintenanceStateRecord> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    const row = await Promise.race([
      prisma.maintenanceState.findUnique({ where: { singletonKey: MAINTENANCE_STATE_SINGLETON_KEY } }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`no answer within ${DURABLE_READ_TIMEOUT_MS}ms`)),
          DURABLE_READ_TIMEOUT_MS
        );
      })
    ]);
    const record = row ? rowToRecord(row) : DEFAULT_STATE;
    lastDurableState = record;
    await writeCache(redis, record);
    return record;
  } catch (error) {
    const cached = await readCache(redis);
    const known = [cached, lastDurableState].filter((record): record is MaintenanceStateRecord => record !== null);
    const fallback = known.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;
    log.error(
      { error: errorText(error), fallbackMode: fallback?.mode ?? null, fallbackPhase: fallback?.phase ?? null },
      fallback
        ? 'Maintenance state could not be read from Postgres; keeping the last known state'
        : 'Maintenance state could not be read from Postgres and nothing is known yet; assuming normal'
    );
    return fallback ?? DEFAULT_STATE;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Writes the state to Postgres first (source of truth), then refreshes the
 * Redis cache and in-process memo. Callers pass a fully-resolved
 * `MaintenanceStateRecord` describing the target state.
 */
export async function writeMaintenanceState(opts: {
  prisma: MaintenanceStatePrismaLike;
  redis: MaintenanceStateRedisLike | null;
  record: Omit<MaintenanceStateRecord, 'updatedAt'> & { updatedAt?: string };
  now?: () => number;
}): Promise<MaintenanceStateRecord> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const setAtIso = opts.record.setAt ?? new Date(nowMs).toISOString();
  const updatedAtIso = opts.record.updatedAt ?? new Date(nowMs).toISOString();
  const dataForDb = {
    singletonKey: MAINTENANCE_STATE_SINGLETON_KEY,
    mode: opts.record.mode,
    phase: opts.record.phase,
    pendingUntil: opts.record.pendingUntil ? new Date(opts.record.pendingUntil) : null,
    activatedAt: opts.record.activatedAt ? new Date(opts.record.activatedAt) : null,
    reason: opts.record.reason,
    setByOpsUserId: opts.record.setByOpsUserId,
    setAt: new Date(setAtIso)
  };

  await opts.prisma.maintenanceState.upsert({
    where: { singletonKey: MAINTENANCE_STATE_SINGLETON_KEY },
    create: dataForDb,
    update: {
      mode: dataForDb.mode,
      phase: dataForDb.phase,
      pendingUntil: dataForDb.pendingUntil,
      activatedAt: dataForDb.activatedAt,
      reason: dataForDb.reason,
      setByOpsUserId: dataForDb.setByOpsUserId,
      setAt: dataForDb.setAt
    }
  });

  const record: MaintenanceStateRecord = {
    mode: opts.record.mode,
    phase: opts.record.phase,
    pendingUntil: opts.record.pendingUntil,
    activatedAt: opts.record.activatedAt,
    reason: opts.record.reason,
    setByOpsUserId: opts.record.setByOpsUserId,
    setAt: setAtIso,
    updatedAt: updatedAtIso
  };

  lastDurableState = record;
  await writeCache(opts.redis, record);
  processCache = { value: record, storedAt: nowMs };
  return record;
}

/**
 * Moves the state on only if nobody has changed it since `from` was read. Everything
 * that is not an operator's explicit choice (cutover job, self-heals, restart shed) must
 * use this instead of `writeMaintenanceState`: those decide on a state read earlier,
 * sometimes minutes earlier, and must not undo what an operator did meanwhile.
 *
 * @returns the saved record, or null when the state had already moved on
 */
export async function transitionMaintenanceState(opts: {
  prisma: MaintenanceStatePrismaLike;
  redis: MaintenanceStateRedisLike | null;
  from: MaintenanceStateRecord;
  to: Omit<MaintenanceStateRecord, 'updatedAt'>;
  now?: () => number;
}): Promise<MaintenanceStateRecord | null> {
  const { from, to } = opts;
  const nowMs = opts.now ? opts.now() : Date.now();
  const { count } = await opts.prisma.maintenanceState.updateMany({
    where: {
      singletonKey: MAINTENANCE_STATE_SINGLETON_KEY,
      mode: from.mode,
      phase: from.phase,
      setAt: new Date(from.setAt)
    },
    data: {
      mode: to.mode,
      phase: to.phase,
      pendingUntil: to.pendingUntil ? new Date(to.pendingUntil) : null,
      activatedAt: to.activatedAt ? new Date(to.activatedAt) : null,
      reason: to.reason,
      setByOpsUserId: to.setByOpsUserId,
      setAt: new Date(to.setAt)
    }
  });
  if (count === 0) {
    const row = await opts.prisma.maintenanceState.findUnique({
      where: { singletonKey: MAINTENANCE_STATE_SINGLETON_KEY }
    });
    if (row) return null;
    // The mode was never changed on this deployment, so there is no row to compare.
    return writeMaintenanceState({ prisma: opts.prisma, redis: opts.redis, record: to, now: () => nowMs });
  }
  const record: MaintenanceStateRecord = { ...to, updatedAt: new Date(nowMs).toISOString() };
  lastDurableState = record;
  await writeCache(opts.redis, record);
  processCache = { value: record, storedAt: nowMs };
  return record;
}

/**
 * Hard cap on how long the BullMQ probe is allowed to take in the hot path.
 * If Redis is slow / unreachable, we'd rather return `'unknown'` and fall
 * back to the long-grace path than block a storefront request. 500 ms is
 * generous for an in-region Redis hit (typical: <5 ms) while still keeping
 * the worst-case page-load impact small.
 */
const ACTIVATION_JOB_PROBE_TIMEOUT_MS = 500;

/**
 * Wraps a verifier with a timeout so a slow probe cannot block the read
 * path. Returns `'unknown'` on timeout or error — the long-grace fallback
 * still applies. Exported for tests and for direct wiring by other call
 * sites that bring their own BullMQ accessor.
 */
export function wrapVerifierWithTimeout(
  verifier: VerifyActivationJobExists,
  timeoutMs: number = ACTIVATION_JOB_PROBE_TIMEOUT_MS
): VerifyActivationJobExists {
  return async (record) => {
    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      return await Promise.race<ActivationJobStatus>([
        verifier(record),
        new Promise<ActivationJobStatus>((resolve) => {
          timeoutHandle = setTimeout(() => resolve('unknown'), timeoutMs);
        })
      ]);
    } catch {
      return 'unknown';
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  };
}

/**
 * Builds a `VerifyActivationJobExists` callback from a BullMQ-shaped queue
 * accessor. Looks the job up by its deterministic id, then falls back to
 * scanning every state a live job can be in for a `maintenance-activation`
 * job whose timestamp is >= the record's `setAt` (i.e. belongs to THIS
 * pending window, not a stale one from a previous maintenance cycle).
 *
 * 'waiting' matters: the cart-cleanup queue is itself paused during drains, and
 * a cutover job parked there is alive. Reporting it missing would promote
 * straight to 'active' and skip the queue and payment drain. BullMQ includes
 * paused jobs when asked for 'waiting' (`sanitizeJobTypes`).
 *
 * The shape is intentionally minimal so the maintenance-state module does
 * NOT depend on `bullmq` directly — keeps it tree-shakeable and lets tests
 * pass in plain mocks.
 */
export interface MaintenanceActivationQueueLike {
  getJob?: (jobId: string) => Promise<unknown>;
  getJobs: (
    types: readonly ('delayed' | 'active' | 'completed' | 'failed' | 'waiting' | 'prioritized')[],
    start?: number,
    end?: number
  ) => Promise<
    Array<{
      name?: string;
      timestamp?: number;
      processedOn?: number | null;
    }>
  >;
}

export function buildBullMQActivationVerifier(
  queue: MaintenanceActivationQueueLike
): VerifyActivationJobExists {
  return async (record): Promise<ActivationJobStatus> => {
    const setAtMs = Date.parse(record.setAt);
    if (!Number.isFinite(setAtMs)) return 'unknown';
    if (queue.getJob && (await queue.getJob(buildMaintenanceActivationJobId(record.setAt)))) {
      return 'present';
    }
    // Jobs enqueued by an older release may carry another id. 25 per state is
    // enough to find a recent one without paging.
    const jobs = await queue.getJobs(
      ['waiting', 'delayed', 'active', 'prioritized', 'completed', 'failed'],
      0,
      25
    );
    const match = jobs.find((j) => {
      if (j.name !== 'maintenance-activation') return false;
      const jobTimestamp = j.timestamp ?? j.processedOn ?? 0;
      // Allow a small clock-skew tolerance (5 s) — operator could have hit
      // the API a moment before the worker's clock ticked over.
      return jobTimestamp >= setAtMs - 5_000;
    });
    return match ? 'present' : 'missing';
  };
}

/**
 * Reads state via a `FastifyRequest` (Fastify exposes `prisma`, `redis`
 * and `queues` decorators on the server instance). Convenience wrapper
 * for the hot path in `loadShedGuard`/`/maintenance/status`.
 *
 * When `fastify.queues.cartCleanup` is available, the read path also
 * wires the BullMQ-aware fast-promote so a stuck-pending state (job
 * never enqueued / worker offline / Redis lost the job) flips to active
 * on the next request instead of waiting the full 7-min grace.
 */
export async function readMaintenanceStateFromRequest(
  request: FastifyRequest
): Promise<MaintenanceStateRecord> {
  const server = request.server as unknown as {
    prisma?: MaintenanceStatePrismaLike;
    redis?: MaintenanceStateRedisLike;
    queues?: { cartCleanup?: MaintenanceActivationQueueLike };
  };
  const prisma = server.prisma;
  const redis = server.redis ?? null;
  if (!prisma) {
    // Without Prisma we cannot consult the durable source — fall back to
    // Redis-only read. This only happens in misconfigured test harnesses.
    const fromCache = await readCache(redis);
    return fromCache ?? DEFAULT_STATE;
  }
  const cartCleanupQueue = server.queues?.cartCleanup;
  // Conditionally include `verifyActivationJob` so exactOptionalPropertyTypes
  // does not see an explicit `undefined`. When unset, readMaintenanceState
  // falls back to the long-grace-only behavior.
  if (!cartCleanupQueue) {
    return readMaintenanceState({ prisma, redis });
  }
  return readMaintenanceState({
    prisma,
    redis,
    verifyActivationJob: wrapVerifierWithTimeout(buildBullMQActivationVerifier(cartCleanupQueue))
  });
}

/**
 * Returns true when the current state indicates Nginx should serve the
 * maintenance page for non-ops routes. Active phase only — pending phase
 * still serves storefront with a warning banner.
 */
export function isMaintenanceActive(state: MaintenanceStateRecord): boolean {
  return state.mode === 'maintenance' && state.phase === 'active';
}

/**
 * Returns true when the storefront should display the warning banner. Both
 * 'pending' and 'active' phases qualify — the banner countdowns to active
 * during pending, then morphs into a "we'll be back shortly" message if it
 * is somehow rendered during active (defence in depth — Nginx blocks active
 * traffic from reaching the frontend SSR anyway).
 */
export function isMaintenancePendingOrActive(state: MaintenanceStateRecord): boolean {
  return state.mode === 'maintenance' && (state.phase === 'pending' || state.phase === 'active');
}
