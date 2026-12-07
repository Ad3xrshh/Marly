import { and, asc, eq, gte, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { aiMessages } from '../db/schema.ts';
import type { ThinkQuotaStatus } from '../types/think.ts';

const DEFAULT_DAILY_MESSAGE_LIMIT = 40;
const MAX_CONFIGURED_DAILY_LIMIT = 500;
const QUOTA_WINDOW_HOURS = 24;
const BURST_WINDOW_MS = 60_000;
const BURST_MAX_REQUESTS = 8;
const MIN_COOLDOWN_MS = 1_500;

export const THINK_QUOTA_LOCK_NAMESPACE = 10101;

type DbExecutor = Pick<typeof db, 'select' | 'execute'>;

/**
 * Lightweight in-memory burst & single-flight limiter per server process.
 * Note: This protects a single Node server against overlapping requests and rapid bursts,
 * but resets on restart and is not shared across horizontally scaled instances.
 * The authoritative daily message quota is enforced persistently in PostgreSQL.
 */
const inFlightUsers = new Set<number>();
const recentRequestTimestamps = new Map<number, number[]>();

export class ThinkRateLimitError extends Error {
  status: number;
  code:
    | 'THINK_CONCURRENT_REQUEST'
    | 'THINK_BURST_LIMIT'
    | 'THINK_DAILY_QUOTA_EXCEEDED'
    | 'THINK_VOICE_CONCURRENT_REQUEST'
    | 'THINK_VOICE_BURST_LIMIT'
    | 'THINK_VOICE_DAILY_LIMIT';
  retryAfterSeconds: number;
  quota?: ThinkQuotaStatus;

  constructor(params: {
    message: string;
    code:
      | 'THINK_CONCURRENT_REQUEST'
      | 'THINK_BURST_LIMIT'
      | 'THINK_DAILY_QUOTA_EXCEEDED'
      | 'THINK_VOICE_CONCURRENT_REQUEST'
      | 'THINK_VOICE_BURST_LIMIT'
      | 'THINK_VOICE_DAILY_LIMIT';
    retryAfterSeconds: number;
    quota?: ThinkQuotaStatus;
  }) {
    super(params.message);
    this.name = 'ThinkRateLimitError';
    this.status = 429;
    this.code = params.code;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.quota = params.quota;
  }
}

export function getConfiguredDailyMessageLimit(): number {
  const raw = process.env.THINK_DAILY_MESSAGE_LIMIT?.trim();
  if (!raw) return DEFAULT_DAILY_MESSAGE_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_DAILY_MESSAGE_LIMIT;
  }
  return Math.min(parsed, MAX_CONFIGURED_DAILY_LIMIT);
}

export function acquireUserBurstGuard(userId: number): () => void {
  if (inFlightUsers.has(userId)) {
    throw new ThinkRateLimitError({
      message: 'THINK is already processing your previous message. Please wait a moment.',
      code: 'THINK_CONCURRENT_REQUEST',
      retryAfterSeconds: 3,
    });
  }

  const now = Date.now();
  const recent = (recentRequestTimestamps.get(userId) ?? []).filter(
    (ts) => now - ts < BURST_WINDOW_MS
  );

  const latest = recent[recent.length - 1];
  if (latest !== undefined && now - latest < MIN_COOLDOWN_MS) {
    const waitSeconds = Math.max(1, Math.ceil((MIN_COOLDOWN_MS - (now - latest)) / 1000));
    throw new ThinkRateLimitError({
      message: `Please wait ${waitSeconds}s before sending another message.`,
      code: 'THINK_BURST_LIMIT',
      retryAfterSeconds: waitSeconds,
    });
  }

  if (recent.length >= BURST_MAX_REQUESTS) {
    const oldest = recent[0];
    const waitSeconds = Math.max(1, Math.ceil((BURST_WINDOW_MS - (now - oldest)) / 1000));
    throw new ThinkRateLimitError({
      message: `Too many THINK messages in a short window. Try again in ${waitSeconds}s.`,
      code: 'THINK_BURST_LIMIT',
      retryAfterSeconds: waitSeconds,
    });
  }

  recent.push(now);
  recentRequestTimestamps.set(userId, recent);
  inFlightUsers.add(userId);

  return () => {
    inFlightUsers.delete(userId);
  };
}

export type ThinkVoiceOperation = 'transcribe' | 'speak';

const DEFAULT_DAILY_VOICE_LIMIT = 120;
const MAX_CONFIGURED_DAILY_VOICE_LIMIT = 1000;
const VOICE_BURST_WINDOW_MS = 60_000;
const VOICE_BURST_MAX_REQUESTS = 15;
const VOICE_MIN_COOLDOWN_MS = 800;

const inFlightVoiceOps = new Set<string>();
const recentVoiceTimestamps = new Map<number, number[]>();

export function getConfiguredDailyVoiceLimit(): number {
  const raw = process.env.THINK_DAILY_VOICE_LIMIT?.trim();
  if (!raw) return DEFAULT_DAILY_VOICE_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_DAILY_VOICE_LIMIT;
  }
  return Math.min(parsed, MAX_CONFIGURED_DAILY_VOICE_LIMIT);
}

/**
 * Lightweight single-process burst & rolling 24h voice rate limiter.
 * Separate from PostgreSQL's 40/day message quota so failed transcriptions or
 * audio replays do not consume the user's daily THINK conversation quota.
 */
export function acquireUserVoiceBurstGuard(
  userId: number,
  operation: ThinkVoiceOperation
): () => void {
  const lockKey = `${userId}:${operation}`;
  if (inFlightVoiceOps.has(lockKey)) {
    throw new ThinkRateLimitError({
      message:
        operation === 'transcribe'
          ? 'THINK is already transcribing your previous recording. Please wait a moment.'
          : 'THINK is already generating audio for your previous request. Please wait a moment.',
      code: 'THINK_VOICE_CONCURRENT_REQUEST',
      retryAfterSeconds: 2,
    });
  }

  const now = Date.now();
  const dailyWindowMs = QUOTA_WINDOW_HOURS * 60 * 60 * 1000;
  const dailyTimestamps = (recentVoiceTimestamps.get(userId) ?? []).filter(
    (ts) => now - ts < dailyWindowMs
  );

  const dailyLimit = getConfiguredDailyVoiceLimit();
  if (dailyTimestamps.length >= dailyLimit) {
    const oldest = dailyTimestamps[0];
    const waitSeconds = Math.max(60, Math.ceil((dailyWindowMs - (now - oldest)) / 1000));
    throw new ThinkRateLimitError({
      message: `Daily THINK voice request limit reached (${dailyLimit} in 24 hours). You can continue using text anytime.`,
      code: 'THINK_VOICE_DAILY_LIMIT',
      retryAfterSeconds: waitSeconds,
    });
  }

  const recentMinute = dailyTimestamps.filter((ts) => now - ts < VOICE_BURST_WINDOW_MS);
  const latest = recentMinute[recentMinute.length - 1];
  if (latest !== undefined && now - latest < VOICE_MIN_COOLDOWN_MS) {
    const waitSeconds = Math.max(1, Math.ceil((VOICE_MIN_COOLDOWN_MS - (now - latest)) / 1000));
    throw new ThinkRateLimitError({
      message: `Please wait ${waitSeconds}s before making another voice request.`,
      code: 'THINK_VOICE_BURST_LIMIT',
      retryAfterSeconds: waitSeconds,
    });
  }

  if (recentMinute.length >= VOICE_BURST_MAX_REQUESTS) {
    const oldest = recentMinute[0];
    const waitSeconds = Math.max(
      1,
      Math.ceil((VOICE_BURST_WINDOW_MS - (now - oldest)) / 1000)
    );
    throw new ThinkRateLimitError({
      message: `Too many voice requests in a short window. Try again in ${waitSeconds}s.`,
      code: 'THINK_VOICE_BURST_LIMIT',
      retryAfterSeconds: waitSeconds,
    });
  }

  dailyTimestamps.push(now);
  recentVoiceTimestamps.set(userId, dailyTimestamps);
  inFlightVoiceOps.add(lockKey);

  return () => {
    inFlightVoiceOps.delete(lockKey);
  };
}

export async function getUserDailyQuotaStatus(
  userId: number,
  executor: DbExecutor = db
): Promise<ThinkQuotaStatus> {
  const dailyLimit = getConfiguredDailyMessageLimit();
  const now = new Date();
  const windowStart = new Date(now.getTime() - QUOTA_WINDOW_HOURS * 60 * 60 * 1000);

  // Count completed assistant replies so failed Gemini requests never consume user quota.
  const rows = await executor
    .select({ createdAt: aiMessages.createdAt })
    .from(aiMessages)
    .where(
      and(
        eq(aiMessages.userId, userId),
        eq(aiMessages.role, 'assistant'),
        gte(aiMessages.createdAt, windowStart)
      )
    )
    .orderBy(asc(aiMessages.createdAt));

  const usedToday = rows.length;
  const remaining = Math.max(0, dailyLimit - usedToday);
  const oldest = rows[0]?.createdAt ?? null;
  const resetsAt =
    usedToday >= dailyLimit && oldest
      ? new Date(oldest.getTime() + QUOTA_WINDOW_HOURS * 60 * 60 * 1000).toISOString()
      : null;

  return {
    dailyLimit,
    usedToday,
    remaining,
    windowHours: QUOTA_WINDOW_HOURS,
    resetsAt,
  };
}

export async function assertUserDailyQuotaAvailable(
  userId: number,
  executor: DbExecutor = db
): Promise<ThinkQuotaStatus> {
  const quota = await getUserDailyQuotaStatus(userId, executor);
  if (quota.remaining <= 0) {
    const retryAfterSeconds = quota.resetsAt
      ? Math.max(60, Math.ceil((Date.parse(quota.resetsAt) - Date.now()) / 1000))
      : 3600;
    throw new ThinkRateLimitError({
      message: `Daily THINK message limit reached (${quota.usedToday}/${quota.dailyLimit} in 24 hours).`,
      code: 'THINK_DAILY_QUOTA_EXCEEDED',
      retryAfterSeconds,
      quota,
    });
  }
  return quota;
}

export async function lockUserQuotaTransaction(tx: DbExecutor, userId: number): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${THINK_QUOTA_LOCK_NAMESPACE}::integer, ${userId}::integer)`
  );
}
