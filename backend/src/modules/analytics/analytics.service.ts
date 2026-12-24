import { AnalyticsEventType, NotificationStatus, OrderStatus, Prisma, ShipmentStatus, type ShippingProvider } from '@prisma/client';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FastifyInstance } from 'fastify';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { bucketKey, startOfBusinessDays } from '@common/time/business-day';
import { redactSensitiveData } from '@common/security/redaction';
import { sendTechnicalFailureAlert } from '@modules/notifications/notification-failure-alert';
import {
  AnalyticsCategoryBreakdownQuery,
  AnalyticsFunnelQuery,
  AnalyticsGranularity,
  AnalyticsRevenueQuery,
  AnalyticsShippingProviderQuery
} from './analytics.types';
import {
  REPLAY_AUDIT_CHAIN,
  appendAuditChainEntry,
  appendAuditChainEntryInTx,
  ensureAuditChain,
  pruneAuditChain
} from '@common/audit/audit-chain';
import {
  parseWebhookInboxRedriveSpec,
  writeWebhookInboxRedrive
} from '@common/reliability/webhook-inbox-reclaim';
import { OrdersService } from '@modules/orders/orders.service';
import { escapeCsvCell } from '@common/security/csv-cell';
type PrismaClientExt = FastifyInstance['prisma'] & {
  adminAuditLog: {
    create: (args: { data: unknown }) => Promise<unknown>;
  };
};

type ReplayAuditEntry = {
  targetType: 'outbox' | 'inbox';
  targetId: string;
  requestedBy: string;
  decision: 'preview' | 'dry-run' | 'requested' | 'enqueued' | 'failed';
  reason: string;
  metadata: Record<string, unknown>;
};

const includedOrderStatuses: OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
  OrderStatus.REFUNDED
];

export class AnalyticsService {
  constructor(private readonly fastify: FastifyInstance) {}

  private replayAuditPath = path.join(process.cwd(), 'artifacts', 'replay-audit', 'replay-decisions.ndjson');
  private replayAuditRetentionDays = Number(process.env.REPLAY_AUDIT_RETENTION_DAYS) || 90;

  private async assertReplayRateLimit(actor: string): Promise<void> {
    const currentMinute = Math.floor(Date.now() / 60000);
    const key = `outbox:replay:actor:${actor}:${currentMinute}`;
    const result = await this.fastify.redis.multi().incr(key).expire(key, 120).exec();
    const count = Number(result?.[0]?.[1] ?? 0);
    if (count > 10) {
      throw new AppError(ERROR_CODES.RATE_LIMIT_EXCEEDED, 'Replay rate limit exceeded', 429);
    }
  }

  private normalizeReplayReason(reason: string | undefined): string {
    const normalized = reason?.trim() ?? '';
    if (normalized.length < 8) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Replay reason must be at least 8 characters', 400);
    }
    return normalized;
  }

  async getRevenue(query: AnalyticsRevenueQuery) {
    const granularity: AnalyticsGranularity = query.granularity ?? 'day';
    const { from, to } = this.resolveRange(query.from, query.to);
    const orders = await this.fastify.prisma.order.findMany({
      where: {
        createdAt: { gte: from, lte: to },
        status: { in: includedOrderStatuses }
      },
      select: {
        createdAt: true,
        total: true
      },
      orderBy: { createdAt: 'asc' }
    });

    const grouped = new Map<string, { revenuePaise: number; ordersCount: number }>();
    for (const order of orders) {
      const bucket = bucketKey(order.createdAt, granularity);
      const current = grouped.get(bucket);
      if (current) {
        current.revenuePaise += order.total;
        current.ordersCount += 1;
      } else {
        grouped.set(bucket, { revenuePaise: order.total, ordersCount: 1 });
      }
    }

    return {
      granularity,
      points: Array.from(grouped.entries()).map(([bucket, value]) => ({
        bucket,
        revenuePaise: value.revenuePaise,
        ordersCount: value.ordersCount
      }))
    };
  }

  async recordEvent(input: {
    eventType: AnalyticsEventType;
    sessionId: string;
    userId?: string;
    payload?: Record<string, unknown>;
  }) {
    await this.fastify.prisma.analyticsEvent.create({
      data: {
        eventType: input.eventType,
        sessionId: input.sessionId,
        ...(input.userId ? { userId: input.userId } : {}),
        payload: (input.payload ?? {}) as Prisma.InputJsonValue
      }
    });
    return { ok: true };
  }

  async getFunnel(query: AnalyticsFunnelQuery) {
    const { from, to } = this.resolveRange(query.from, query.to);
    const eventTypes: AnalyticsEventType[] = [
      AnalyticsEventType.PRODUCT_VIEW,
      AnalyticsEventType.ADD_TO_CART,
      AnalyticsEventType.CHECKOUT_STARTED,
      AnalyticsEventType.PAYMENT_INITIATED,
      AnalyticsEventType.PURCHASE
    ];

    // Every stage counts shoppers: of those who viewed a product in this period, how many went on.
    // The browser and the server record the same steps under different session ids (browser id, cart
    // token, order id), so a shopper is the signed-in user, or the browser until it signs in.
    // Old `product:<slug>` views (no longer written) name a product, not a shopper. Starting from the viewers also leaves
    // out a guest's cart token, which repeats what the browser recorded.
    const rows = await this.fastify.prisma.$queryRaw<Array<{ event_type: string; unique_sessions: bigint }>>`
      WITH events AS (
        SELECT "eventType"::text AS event_type,
               COALESCE("userId", MIN("userId") OVER (PARTITION BY "sessionId"), "sessionId") AS shopper
        FROM "AnalyticsEvent"
        WHERE "eventType"::text = ANY(${eventTypes}::text[])
          AND "occurredAt" >= ${from.toISOString()}::timestamp
          AND "occurredAt" <= ${to.toISOString()}::timestamp
          AND "sessionId" NOT LIKE 'product:%'
      )
      SELECT event_type, COUNT(DISTINCT shopper) AS unique_sessions
      FROM events
      WHERE shopper IN (SELECT shopper FROM events WHERE event_type = ${AnalyticsEventType.PRODUCT_VIEW})
      GROUP BY event_type
    `;

    const countMap = new Map<AnalyticsEventType, number>();
    for (const row of rows) {
      countMap.set(row.event_type as AnalyticsEventType, Number(row.unique_sessions));
    }

    const base = countMap.get(AnalyticsEventType.PRODUCT_VIEW) ?? 0;
    return {
      steps: eventTypes.map((eventType) => {
        const count = countMap.get(eventType) ?? 0;
        const conversionRatePercent = base > 0 ? Number(((count / base) * 100).toFixed(2)) : 0;
        return {
          eventType,
          count,
          conversionRatePercent
        };
      })
    };
  }

  /**
   * Variants CURRENTLY at or below their low-stock threshold — computed from live
   * inventory (on-hand minus active cart reservations), NOT from the historical
   * `lowStockAlertEvent` log. The log showed the quantity captured at alert time, so a
   * variant restocked back to full still appeared as a qty-0 alert forever; this reflects
   * the real current state and disappears the moment stock is replenished.
   */
  async getInventoryAlerts() {
    let inventory: Array<{
      variantId: string;
      quantity: number;
      lowStockThreshold: number;
      updatedAt: Date;
      variant: { name: string; sku: string; product: { name: string } };
    }>;
    try {
      inventory = await this.fastify.prisma.inventory.findMany({
        orderBy: { quantity: 'asc' },
        select: {
          variantId: true,
          quantity: true,
          lowStockThreshold: true,
          updatedAt: true,
          variant: {
            select: { name: true, sku: true, product: { select: { name: true } } }
          }
        }
      });
    } catch (error) {
      // Gracefully degrade to empty report when migration is not applied in local/dev DB.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2021'
      ) {
        return { items: [] };
      }
      throw error;
    }

    const reserved = await this.fastify.prisma.cartReservation.groupBy({
      by: ['variantId'],
      where: { expiresAt: { gt: new Date() } },
      _sum: { quantity: true }
    });
    const reservedByVariant = new Map(reserved.map((r) => [r.variantId, r._sum.quantity ?? 0]));

    const items = inventory
      .map((item) => {
        const available = Math.max(item.quantity - (reservedByVariant.get(item.variantId) ?? 0), 0);
        return {
          variantId: item.variantId,
          sku: item.variant.sku,
          variantName: item.variant.name,
          // Report AVAILABLE stock (on-hand minus reservations) — the number that matters
          // for "can I still sell this", matching the storefront out-of-stock gate.
          quantity: available,
          lowStockThreshold: item.lowStockThreshold,
          productName: item.variant.product.name,
          occurredAt: item.updatedAt.toISOString()
        };
      })
      .filter((item) => item.quantity <= item.lowStockThreshold);

    return { items };
  }

  async exportRevenueCsv(query: AnalyticsRevenueQuery) {
    const data = await this.getRevenue(query);
    const header = ['bucket', 'ordersCount', 'revenuePaise'];
    const rows = data.points.map((point) => [point.bucket, String(point.ordersCount), String(point.revenuePaise)]);
    const escapeCsv = escapeCsvCell;
    return [header.map(escapeCsv).join(','), ...rows.map((row) => row.map((value) => escapeCsv(value)).join(','))].join('\n');
  }

  async getNotificationDeliveryStats(query: AnalyticsFunnelQuery) {
    const { from, to } = this.resolveRange(query.from, query.to);
    const grouped = await this.fastify.prisma.notificationLog.groupBy({
      by: ['channel', 'status'],
      where: {
        createdAt: { gte: from, lte: to }
      },
      _count: { status: true }
    });

    const aggregate = new Map<string, { total: number; sent: number; failed: number }>();
    for (const row of grouped) {
      const existing = aggregate.get(row.channel) ?? { total: 0, sent: 0, failed: 0 };
      existing.total += row._count.status;
      if (row.status === NotificationStatus.SENT) {
        existing.sent += row._count.status;
      }
      if (row.status === NotificationStatus.FAILED) {
        existing.failed += row._count.status;
      }
      aggregate.set(row.channel, existing);
    }

    return {
      channels: Array.from(aggregate.entries()).map(([channel, stats]) => ({
        channel,
        total: stats.total,
        sent: stats.sent,
        failed: stats.failed,
        deliveryRatePercent: stats.total > 0 ? Number(((stats.sent / stats.total) * 100).toFixed(2)) : 0
      }))
    };
  }

  async getCategoryBreakdown(query: AnalyticsCategoryBreakdownQuery) {
    const { from, to } = this.resolveRange(query.from, query.to);
    // Added up per size by the database: loading every order line of a long range takes gigabytes.
    const sold = await this.fastify.prisma.orderItem.groupBy({
      by: ['variantId'],
      where: { order: { createdAt: { gte: from, lte: to }, status: { in: includedOrderStatuses } } },
      _sum: { totalPrice: true },
      orderBy: { variantId: 'asc' }
    });
    const variants = await this.fastify.prisma.productVariant.findMany({
      where: { id: { in: sold.map((row) => row.variantId) } },
      select: { id: true, product: { select: { categoryId: true, category: { select: { name: true } } } } }
    });
    const productByVariant = new Map(variants.map((variant) => [variant.id, variant.product]));

    const categoryRevenue = new Map<string, { categoryName: string; revenuePaise: number }>();
    for (const row of sold) {
      const product = productByVariant.get(row.variantId);
      // Cannot happen: a size with order lines cannot be deleted.
      if (!product) continue;
      const revenuePaise = row._sum.totalPrice ?? 0;
      const existing = categoryRevenue.get(product.categoryId);
      if (existing) {
        existing.revenuePaise += revenuePaise;
      } else {
        categoryRevenue.set(product.categoryId, { categoryName: product.category.name, revenuePaise });
      }
    }

    const totalRevenue = Array.from(categoryRevenue.values()).reduce((sum, item) => sum + item.revenuePaise, 0);
    const items = Array.from(categoryRevenue.entries())
      .map(([categoryId, value]) => ({
        categoryId,
        categoryName: value.categoryName,
        revenuePaise: value.revenuePaise,
        sharePercent: totalRevenue > 0 ? Number(((value.revenuePaise / totalRevenue) * 100).toFixed(2)) : 0
      }))
      .sort((a, b) => b.revenuePaise - a.revenuePaise);

    return { items };
  }

  async getShippingProviderStats(query: AnalyticsShippingProviderQuery) {
    const { from, to } = this.resolveRange(query.from, query.to);

    const createdAt = { gte: from, lte: to };
    const status = { in: includedOrderStatuses };
    const grouped = await this.fastify.prisma.shipment.groupBy({
      by: ['provider', 'status'],
      where: { createdAt, order: { status } },
      _count: { _all: true },
      orderBy: { provider: 'asc' }
    });

    const providerMap = new Map<ShippingProvider, { shipmentsCount: number; revenuePaise: number; deliveredCount: number }>();
    for (const row of grouped) {
      const current = providerMap.get(row.provider) ?? { shipmentsCount: 0, revenuePaise: 0, deliveredCount: 0 };
      current.shipmentsCount += row._count._all;
      if (row.status === ShipmentStatus.DELIVERED) {
        current.deliveredCount += row._count._all;
      }
      providerMap.set(row.provider, current);
    }
    // An order has at most one shipment, so its total counts once.
    for (const [provider, stats] of providerMap) {
      const orders = await this.fastify.prisma.order.aggregate({
        where: { status, shipment: { is: { provider, createdAt } } },
        _sum: { total: true }
      });
      stats.revenuePaise = orders._sum.total ?? 0;
    }

    const totalShipments = grouped.reduce((sum, row) => sum + row._count._all, 0);
    return {
      providers: Array.from(providerMap.entries())
        .map(([provider, stats]) => ({
          provider,
          shipmentsCount: stats.shipmentsCount,
          revenuePaise: stats.revenuePaise,
          deliveredCount: stats.deliveredCount,
          sharePercent: totalShipments > 0 ? Number(((stats.shipmentsCount / totalShipments) * 100).toFixed(2)) : 0
        }))
        .sort((a, b) => b.shipmentsCount - a.shipmentsCount),
      totalShipments
    };
  }

  async listReconciliationIssues(query: { page?: number; limit?: number }) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;
    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.reconciliationIssue.findMany({
        where: { isResolved: false },
        orderBy: { detectedAt: 'desc' },
        skip,
        take: limit
      }),
      this.fastify.prisma.reconciliationIssue.count({
        where: { isResolved: false }
      })
    ]);
    return {
      items: items.map((item) => {
        const normalizedDetails = this.normalizeReconciliationDetails(item.details);
        return {
          id: item.id,
          issueType: item.issueType,
          aggregateRef: item.aggregateRef,
          isResolved: item.isResolved,
          severity: normalizedDetails.severity,
          classification: normalizedDetails.healPolicy,
          ageSeconds: Math.max(0, Math.floor((Date.now() - item.detectedAt.getTime()) / 1000)),
          resolutionAction: normalizedDetails.healPolicy === 'auto_heal_safe' ? 'auto' : 'manual',
          detectedAt: item.detectedAt.toISOString(),
          resolvedAt: item.resolvedAt?.toISOString(),
          details: normalizedDetails
        };
      }),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  private assertReplayApproval(approvalToken?: string): void {
    const expected = process.env.REPLAY_APPROVAL_TOKEN?.trim();
    if (!expected) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Replay approval is not configured', 500, {
        code: 'REPLAY_APPROVAL_TOKEN_MISSING'
      });
    }
    if (!approvalToken || approvalToken.trim() !== expected) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Replay approval token is invalid', 403);
    }
  }

  private normalizeReconciliationDetails(details: Prisma.JsonValue): {
    healPolicy: string;
    severity: string;
    retryable?: boolean;
    retryAfterSeconds?: number | null;
    recommendation?: string;
    correlationId?: string;
    traceId?: string;
  } {
    const raw = (details && typeof details === 'object' && !Array.isArray(details))
      ? (details as Record<string, unknown>)
      : {};
    const healPolicy = typeof raw.healPolicy === 'string' && raw.healPolicy.trim().length > 0
      ? raw.healPolicy.trim()
      : 'manual_review';
    const severity = typeof raw.severity === 'string' && raw.severity.trim().length > 0
      ? raw.severity.trim()
      : 'unknown';
    const normalized: {
      healPolicy: string;
      severity: string;
      retryable?: boolean;
      retryAfterSeconds?: number | null;
      recommendation?: string;
      correlationId?: string;
      traceId?: string;
    } = { healPolicy, severity };
    if (typeof raw.retryable === 'boolean') {
      normalized.retryable = raw.retryable;
    }
    if (typeof raw.retryAfterSeconds === 'number' && Number.isFinite(raw.retryAfterSeconds)) {
      normalized.retryAfterSeconds = Math.max(0, Math.floor(raw.retryAfterSeconds));
    } else if (raw.retryAfterSeconds === null) {
      normalized.retryAfterSeconds = null;
    }
    if (typeof raw.recommendation === 'string' && raw.recommendation.trim().length > 0) {
      normalized.recommendation = raw.recommendation.trim().slice(0, 300);
    }
    if (typeof raw.correlationId === 'string' && raw.correlationId.trim().length > 0) {
      normalized.correlationId = raw.correlationId.trim().slice(0, 128);
    }
    if (typeof raw.traceId === 'string' && raw.traceId.trim().length > 0) {
      normalized.traceId = raw.traceId.trim().slice(0, 128);
    }
    return normalized;
  }

  /**
   * Makes sure the durable replay audit chain exists and applies retention to it.
   * Runs before every replay decision, and throws if the chain is unavailable: a
   * replay that cannot be recorded must not happen.
   */
  private async prepareReplayAudit(): Promise<void> {
    try {
      await ensureAuditChain(this.fastify.prisma, REPLAY_AUDIT_CHAIN, async () => ({
        source: 'file:artifacts/replay-audit/replay-decisions.ndjson',
        lastKnownDigest: await this.readLastReplayDigest()
      }));
    } catch (error) {
      this.failReplayAudit(error);
    }
    try {
      const cutoff = new Date(Date.now() - this.replayAuditRetentionDays * 24 * 60 * 60 * 1000);
      await pruneAuditChain(this.fastify.prisma, REPLAY_AUDIT_CHAIN, cutoff);
    } catch (error) {
      // Keeping old entries a little longer is harmless; the replay goes on.
      this.fastify.log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Replay audit retention failed; expired entries kept'
      );
    }
  }

  /** Alerts, then refuses the request because its audit record cannot be written. */
  private failReplayAudit(error: unknown): never {
    const errorMessage = error instanceof Error ? error.message : 'Unknown replay audit write error';
    void sendTechnicalFailureAlert({
      prisma: this.fastify.prisma,
      template: 'AnalyticsReplayAuditWrite',
      channel: 'UNKNOWN',
      recipient: 'replay-audit-chain',
      errorMessage,
      failureStage: 'CORE_LOGIC',
      domain: 'analytics',
      component: 'replay-audit-append'
    });
    this.fastify.log.error({ error: errorMessage }, 'Replay audit entry could not be written');
    throw new AppError(
      ERROR_CODES.INTERNAL_ERROR,
      'The replay audit record could not be written, so nothing was replayed. Try again shortly.',
      503
    );
  }

  private toReplayAuditPayload(entry: ReplayAuditEntry): Record<string, unknown> {
    return {
      timestamp: new Date().toISOString(),
      ...entry,
      metadata: this.redactReplayMetadata(entry.metadata),
      retentionDays: this.replayAuditRetentionDays
    };
  }

  /** Records a decision that has no side effect of its own (preview, dry run). */
  private async recordReplayDecision(entry: ReplayAuditEntry): Promise<void> {
    await this.prepareReplayAudit();
    try {
      await appendAuditChainEntry(this.fastify.prisma, REPLAY_AUDIT_CHAIN, this.toReplayAuditPayload(entry));
    } catch (error) {
      this.failReplayAudit(error);
    }
  }

  /**
   * Records what became of a replay whose request is already on the chain. The side
   * effect has happened, so a failure here is alerted, not returned to the caller.
   */
  private async recordReplayOutcome(entry: ReplayAuditEntry): Promise<void> {
    try {
      await appendAuditChainEntry(this.fastify.prisma, REPLAY_AUDIT_CHAIN, this.toReplayAuditPayload(entry));
    } catch (error) {
      try {
        this.failReplayAudit(error);
      } catch {
        // Already logged and alerted.
      }
    }
  }

  /** Last digest of the pre-Postgres NDJSON file. That file is never modified. */
  private async readLastReplayDigest(): Promise<string | null> {
    try {
      const lastLine = (await this.readReplayAuditLines()).at(-1);
      if (!lastLine) return null;
      const parsed = JSON.parse(lastLine) as { chainDigest?: unknown; digest?: unknown };
      const digest = parsed.chainDigest ?? parsed.digest;
      return typeof digest === 'string' ? digest : null;
    } catch {
      return null;
    }
  }

  private async readReplayAuditLines(): Promise<string[]> {
    try {
      const content = await fs.readFile(this.replayAuditPath, 'utf8');
      return content.split('\n').filter(Boolean);
    } catch (error) {
      const errorCode = (error as { code?: string }).code;
      if (errorCode === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  private sanitizeErrorMessage(value: string | null): string | undefined {
    if (!value) {
      return undefined;
    }
    const sanitized = redactSensitiveData(value);
    const text = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized);
    return text.length > 512 ? `${text.slice(0, 512)}...[TRUNCATED]` : text;
  }

  private redactEventKey(eventKey: string): string {
    const digest = crypto.createHash('sha256').update(eventKey).digest('hex').slice(0, 16);
    return `ek_${digest}`;
  }

  private redactReplayMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
    const sensitive = /token|secret|signature|password|authorization|cookie/i;
    const visit = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map((item) => visit(item));
      }
      if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        return Object.fromEntries(
          Object.entries(obj).map(([key, raw]) => {
            if (sensitive.test(key)) {
              return [key, '[REDACTED]'];
            }
            return [key, visit(raw)];
          })
        );
      }
      if (typeof value === 'string' && value.length > 512) {
        return `${value.slice(0, 512)}...[TRUNCATED]`;
      }
      return value;
    };
    return visit(metadata) as Record<string, unknown>;
  }

  async previewOutboxDeadLetterReplay(input: { outboxMessageId: string; requestedBy: string }) {
    const outbox = await this.fastify.prisma.outboxMessage.findUnique({
      where: { id: input.outboxMessageId },
      select: {
        id: true,
        status: true,
        queueName: true,
        jobName: true,
        attemptCount: true,
        payload: true,
        lastError: true,
        updatedAt: true
      }
    });
    if (!outbox || outbox.status !== 'FAILED') {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Failed outbox message not found', 404);
    }

    const preview = {
      id: outbox.id,
      current: {
        status: outbox.status,
        attemptCount: outbox.attemptCount,
        ...(this.sanitizeErrorMessage(outbox.lastError)
          ? { lastError: this.sanitizeErrorMessage(outbox.lastError) }
          : {}),
        updatedAt: outbox.updatedAt.toISOString()
      },
      proposed: {
        action: 'enqueue-replay',
        nextJobName: 'replay-dead-letter',
        // The dispatcher starts a replayed message over with a clean count.
        nextAttemptCount: 0
      },
      diff: {
        fields: ['status', 'attemptCount', 'lastError'],
        payloadFingerprint: crypto.createHash('sha256').update(JSON.stringify(outbox.payload)).digest('hex')
      }
    };

    await this.recordReplayDecision({
      targetType: 'outbox',
      targetId: outbox.id,
      requestedBy: input.requestedBy,
      decision: 'preview',
      reason: 'preview',
      metadata: preview
    });

    return preview;
  }

  async replayOutboxDeadLetter(input: {
    outboxMessageId: string;
    requestedBy: string;
    reason?: string;
    dryRun?: boolean;
    approvalToken?: string;
  }) {
    await this.assertReplayRateLimit(input.requestedBy);
    this.assertReplayApproval(input.approvalToken);
    const outbox = await this.fastify.prisma.outboxMessage.findUnique({
      where: { id: input.outboxMessageId },
      select: {
        id: true,
        status: true,
        queueName: true,
        jobName: true,
        attemptCount: true,
        lastError: true,
        updatedAt: true
      }
    });
    if (!outbox || outbox.status !== 'FAILED') {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Failed outbox message not found', 404);
    }

    if (!this.fastify.queues.outboxDispatch) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Outbox dispatch queue is unavailable', 500);
    }

    const replayReason = this.normalizeReplayReason(input.reason);
    const auditStamp = `[replay-request actor=${input.requestedBy} reason=${replayReason} at=${new Date().toISOString()}]`;
    const auditEntry = {
      targetType: 'outbox' as const,
      targetId: outbox.id,
      requestedBy: input.requestedBy,
      reason: replayReason,
      metadata: {
        queueName: outbox.queueName,
        jobName: outbox.jobName,
        attemptCount: outbox.attemptCount
      }
    };

    if (input.dryRun) {
      // A dry run changes nothing: the message row is not touched.
      await this.recordReplayDecision({ ...auditEntry, decision: 'dry-run' });
      const currentError = this.sanitizeErrorMessage(outbox.lastError);
      return {
        id: outbox.id,
        status: outbox.status,
        queueName: outbox.queueName,
        jobName: outbox.jobName,
        attemptCount: outbox.attemptCount,
        ...(currentError ? { lastError: currentError } : {}),
        mode: 'dry-run'
      };
    }

    await this.prepareReplayAudit();
    const nextLastError = [auditStamp, outbox.lastError].filter(Boolean).join(' | ').slice(0, 1000);
    await this.fastify.prisma.$transaction(async (tx) => {
      // The CAS includes updatedAt: this write leaves the status at FAILED (the
      // worker moves it), so matching on status alone let every concurrent replay
      // through. The first one bumps updatedAt and the rest match nothing.
      const claimed = await tx.outboxMessage.updateMany({
        where: { id: outbox.id, status: 'FAILED', updatedAt: outbox.updatedAt },
        data: { lastError: nextLastError }
      });
      if (claimed.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Outbox message already being replayed or status changed', 409);
      }
      await appendAuditChainEntryInTx(
        tx,
        REPLAY_AUDIT_CHAIN,
        this.toReplayAuditPayload({ ...auditEntry, decision: 'requested' })
      );
    });

    try {
      await this.fastify.queues.outboxDispatch.add(
        'replay-dead-letter',
        { outboxMessageId: outbox.id, requestedBy: input.requestedBy, reason: replayReason },
        // Deterministic per claimed row version, so BullMQ can dedupe a repeated add.
        { jobId: `replay-dead-letter-${outbox.id}-${outbox.updatedAt.getTime()}` }
      );
    } catch (error) {
      // The message is still FAILED, so the operator can simply replay it again.
      await this.recordReplayOutcome({ ...auditEntry, decision: 'failed' });
      throw error;
    }
    await this.recordReplayOutcome({ ...auditEntry, decision: 'enqueued' });
    const adminAuditLogDelegate = (this.fastify.prisma as PrismaClientExt).adminAuditLog;
    await adminAuditLogDelegate.create({
      data: {
        adminUserId: input.requestedBy,
        action: 'analytics.outbox.replay',
        resourceType: 'outbox',
        resourceId: outbox.id,
        requestPath: '/api/v1/admin/analytics/outbox-dead-letter/:id/replay',
        method: 'POST',
        outcome: 'SUCCESS',
        statusCode: 200,
        summary: {
          mode: 'enqueued',
          reason: replayReason,
          queueName: outbox.queueName,
          jobName: outbox.jobName
        } as Prisma.InputJsonValue
      }
    });

    return {
      id: outbox.id,
      status: outbox.status,
      queueName: outbox.queueName,
      jobName: outbox.jobName,
      attemptCount: outbox.attemptCount,
      lastError: this.sanitizeErrorMessage(nextLastError),
      mode: 'enqueued'
    };
  }

  async listOutboxDeadLetters(query: { page?: number; limit?: number }) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;
    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.outboxMessage.findMany({
        where: { status: 'FAILED' },
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit
      }),
      this.fastify.prisma.outboxMessage.count({
        where: { status: 'FAILED' }
      })
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        queueName: item.queueName,
        jobName: item.jobName,
        attemptCount: item.attemptCount,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        ...(this.sanitizeErrorMessage(item.lastError)
          ? { lastError: this.sanitizeErrorMessage(item.lastError) }
          : {})
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async listWebhookInboxFailures(query: { page?: number; limit?: number }) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;
    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.webhookInboxEvent.findMany({
        where: { status: 'FAILED' },
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit
      }),
      this.fastify.prisma.webhookInboxEvent.count({
        where: { status: 'FAILED' }
      })
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        provider: item.provider,
        eventKey: this.redactEventKey(item.eventKey),
        eventName: item.eventName,
        status: item.status,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        ...(this.sanitizeErrorMessage(item.lastError)
          ? { lastError: this.sanitizeErrorMessage(item.lastError) }
          : {})
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async previewInboxFailureReplay(input: { inboxEventId: string; requestedBy: string }) {
    const inbox = await this.fastify.prisma.webhookInboxEvent.findUnique({
      where: { id: input.inboxEventId },
      select: {
        id: true,
        status: true,
        provider: true,
        eventName: true,
        eventKey: true,
        lastError: true,
        updatedAt: true
      }
    });
    if (!inbox || inbox.status !== 'FAILED') {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Failed inbox event not found', 404);
    }
    const preview = {
      id: inbox.id,
      current: {
        status: inbox.status,
        ...(this.sanitizeErrorMessage(inbox.lastError)
          ? { lastError: this.sanitizeErrorMessage(inbox.lastError) }
          : {}),
        updatedAt: inbox.updatedAt.toISOString()
      },
      proposed: {
        action: 'canonical-reprocess',
        operationType: 'canonical_reprocess',
        nextStatus: 'ENQUEUED'
      },
      diff: {
        fields: ['status', 'lastError'],
        eventRef: `${inbox.provider}:${this.redactEventKey(inbox.eventKey)}`,
        idempotencyKeyMapping: {
          provider: inbox.provider,
          eventKey: this.redactEventKey(inbox.eventKey)
        }
      }
    };
    await this.recordReplayDecision({
      targetType: 'inbox',
      targetId: inbox.id,
      requestedBy: input.requestedBy,
      decision: 'preview',
      reason: 'preview',
      metadata: preview
    });
    return preview;
  }

  async replayInboxFailure(input: {
    inboxEventId: string;
    requestedBy: string;
    reason?: string;
    dryRun?: boolean;
    approvalToken?: string;
    operationType?: 'canonical_reprocess' | 'mark_processing';
    rawPayload?: string;
    verificationHeader?: string;
  }) {
    await this.assertReplayRateLimit(input.requestedBy);
    this.assertReplayApproval(input.approvalToken);
    const inbox = await this.fastify.prisma.webhookInboxEvent.findUnique({
      where: { id: input.inboxEventId },
      select: {
        id: true,
        status: true,
        provider: true,
        eventName: true,
        eventKey: true,
        payloadHash: true,
        redriveSpec: true,
        lastError: true
      }
    });
    if (!inbox || inbox.status !== 'FAILED') {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Failed inbox event not found', 404);
    }
    const replayReason = this.normalizeReplayReason(input.reason);
    const operationType = input.operationType ?? 'canonical_reprocess';
    const auditStamp = `[inbox-replay actor=${input.requestedBy} reason=${replayReason} at=${new Date().toISOString()}]`;
    const nextLastError = [auditStamp, inbox.lastError].filter(Boolean).join(' | ').slice(0, 1000);
    const redactedEventKey = this.redactEventKey(inbox.eventKey);
    const auditEntry = {
      targetType: 'inbox' as const,
      targetId: inbox.id,
      requestedBy: input.requestedBy,
      reason: replayReason,
      metadata: {
        operationType,
        provider: inbox.provider,
        eventKey: redactedEventKey,
        eventName: inbox.eventName
      }
    };
    const respond = (status: string, mode: 'dry-run' | 'enqueued' | 'canonical_reprocess') => ({
      id: inbox.id,
      provider: inbox.provider,
      eventKey: redactedEventKey,
      status,
      mode
    });

    // A replay may only ever repeat the event that failed. The stored hash is of the
    // exact bytes the provider sent, so any other payload is refused.
    if (
      input.rawPayload !== undefined &&
      crypto.createHash('sha256').update(input.rawPayload).digest('hex') !== inbox.payloadHash
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'rawPayload is not the payload of this inbox event',
        400
      );
    }

    if (input.dryRun) {
      await this.recordReplayDecision({ ...auditEntry, decision: 'dry-run' });
      return respond(inbox.status, 'dry-run');
    }

    await this.prepareReplayAudit();
    const spec = parseWebhookInboxRedriveSpec(inbox.redriveSpec);

    if (operationType === 'mark_processing' && !spec) {
      // The sweep could only fail it again, and meanwhile a provider retry would be
      // acknowledged as a duplicate of an event nobody is processing.
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'This event has no stored message to re-drive. Use canonical_reprocess with the raw payload.',
        400
      );
    }
    if (!spec) {
      return this.replayLegacyInboxEvent({ ...input, inbox, auditEntry, nextLastError, respond });
    }

    // Claim, side effect and audit record commit together. The row lock taken by the
    // CAS makes a concurrent replay wait and then match nothing, and a crash at any
    // point rolls everything back to FAILED, so the event is neither applied twice
    // nor left half replayed.
    const outcome = await this.fastify.prisma.$transaction(async (tx) => {
      const enqueue = operationType === 'canonical_reprocess';
      const claimed = await tx.webhookInboxEvent.updateMany({
        where: { id: inbox.id, status: 'FAILED' },
        data: enqueue
          ? { status: 'ENQUEUED', enqueuedAt: new Date(), lastError: nextLastError }
          : // Handed to the stuck-PROCESSING sweep, which re-drives it.
            { status: 'PROCESSING', reclaimAttempts: 0, lastError: nextLastError }
      });
      if (claimed.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Inbox event already being replayed or status changed', 409);
      }
      const redrive = enqueue ? await writeWebhookInboxRedrive(tx, spec) : null;
      await appendAuditChainEntryInTx(
        tx,
        REPLAY_AUDIT_CHAIN,
        this.toReplayAuditPayload({
          ...auditEntry,
          decision: 'enqueued',
          metadata: { ...auditEntry.metadata, ...(redrive ? { outbox: redrive } : {}) }
        })
      );
      return enqueue
        ? respond('ENQUEUED', 'canonical_reprocess')
        : respond('PROCESSING', 'enqueued');
    });

    await this.recordInboxReplayAdminLog(input.requestedBy, inbox, outcome.mode, replayReason);
    return outcome;
  }

  /**
   * Replays an event stored before inbox rows carried their outbox message. Only the
   * provider handler can rebuild that message, so the raw payload is sent through it
   * again. The handler claims the row itself (FAILED -> PROCESSING), which is what
   * keeps concurrent replays apart; claiming here first would make it see a duplicate.
   */
  private async replayLegacyInboxEvent(input: {
    rawPayload?: string;
    verificationHeader?: string;
    inbox: { id: string; provider: string; eventKey: string };
    auditEntry: Omit<ReplayAuditEntry, 'decision'>;
    nextLastError: string;
    respond: (status: string, mode: 'canonical_reprocess') => {
      id: string;
      provider: string;
      eventKey: string;
      status: string;
      mode: 'dry-run' | 'enqueued' | 'canonical_reprocess';
    };
  }) {
    const { inbox, auditEntry } = input;
    if (!input.rawPayload || !input.verificationHeader) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'This event has no stored message to re-drive: rawPayload and verificationHeader are required',
        400
      );
    }
    await this.recordReplayDecision({ ...auditEntry, decision: 'requested' });

    const ordersService = new OrdersService(this.fastify);
    try {
      if (inbox.provider === 'razorpay') {
        await ordersService.processPaymentWebhook(input.verificationHeader, input.rawPayload, inbox.eventKey);
      } else {
        await ordersService.processShippingWebhook(input.verificationHeader, input.rawPayload);
      }
    } catch (error) {
      await this.fastify.prisma.webhookInboxEvent.updateMany({
        where: { id: inbox.id, status: 'FAILED' },
        data: {
          lastError: [input.nextLastError, error instanceof Error ? error.message : String(error)]
            .join(' | ')
            .slice(0, 1000)
        }
      });
      await this.recordReplayOutcome({ ...auditEntry, decision: 'failed' });
      throw error;
    }

    // The handler answers `received` even when it did nothing (event lock still held,
    // enqueue failure), so the row is the only evidence that the event was taken up.
    const after = await this.fastify.prisma.webhookInboxEvent.findUnique({
      where: { id: inbox.id },
      select: { status: true }
    });
    if (!after || after.status === 'FAILED') {
      await this.recordReplayOutcome({ ...auditEntry, decision: 'failed' });
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'The webhook handler did not take up this event (its 24-hour duplicate lock may still be held). It is still FAILED.',
        409
      );
    }
    await this.recordReplayOutcome({ ...auditEntry, decision: 'enqueued' });
    await this.recordInboxReplayAdminLog(auditEntry.requestedBy, inbox, 'canonical_reprocess', auditEntry.reason);
    return input.respond(after.status, 'canonical_reprocess');
  }

  private async recordInboxReplayAdminLog(
    adminUserId: string,
    inbox: { id: string; provider: string },
    mode: string,
    reason: string
  ): Promise<void> {
    await this.fastify.prisma.adminAuditLog.create({
      data: {
        adminUserId,
        action: 'analytics.inbox.replay',
        resourceType: 'webhookInboxEvent',
        resourceId: inbox.id,
        requestPath: '/api/v1/admin/analytics/inbox-failures/:id/replay',
        method: 'POST',
        outcome: 'SUCCESS',
        statusCode: 200,
        summary: { mode, reason, provider: inbox.provider }
      }
    });
  }

  private resolveRange(fromInput?: string, toInput?: string) {
    const to = toInput ? new Date(toInput) : new Date();
    const from = fromInput ? new Date(fromInput) : startOfBusinessDays(to, 30);

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid date range', 400);
    }
    return { from, to };
  }
}
