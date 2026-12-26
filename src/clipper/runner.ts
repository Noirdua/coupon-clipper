import { getSessionPath, type AppConfig } from "../config.js";
import { loadSession, saveSession } from "../auth/sessionStore.js";
import type { ClipperDatabase } from "../db/database.js";
import { getAdapter } from "../stores/index.js";
import {
  RateLimitError,
  SessionExpiredError,
  type NormalizedOffer,
  type SessionData,
  type StoreAdapter,
} from "../stores/types.js";

export interface ClipProgressEvent {
  phase: "fetching" | "clipping" | "done" | "error";
  message: string;
  offersSeen?: number;
  clippedSoFar?: number;
  totalToClip?: number;
  failed?: number;
}

export interface ClipAccountOptions {
  accountName: string;
  dryRun?: boolean;
  limit?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  maxRetries?: number;
  adapterOverride?: StoreAdapter;
  onProgress?: (event: ClipProgressEvent) => void;
}

export interface ClipAccountResult {
  accountName: string;
  banner: string;
  offersSeen: number;
  newlyClipped: number;
  alreadyClipped: number;
  failed: number;
  snapshotsRecorded: number;
  status: "success" | "partial" | "dry-run" | "expired" | "error";
  errorMessage?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitter(minMs: number, maxMs: number): number {
  if (maxMs <= minMs) return Math.max(0, minMs);
  return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

export async function clipAccount(
  config: AppConfig,
  db: ClipperDatabase,
  options: ClipAccountOptions,
): Promise<ClipAccountResult> {
  const sessionPath = getSessionPath(config, options.accountName);
  const initialSession = loadSession(sessionPath);
  if (!initialSession) {
    throw new Error(
      `No saved session for account "${options.accountName}". Run 'npm run cli -- login --account ${options.accountName} --banner safeway' first.`,
    );
  }

  let session: SessionData = initialSession;
  const adapter = options.adapterOverride ?? getAdapter(session.adapter || "albertsons");
  const accountRecord = db.upsertAccount({
    name: options.accountName,
    adapter: adapter.id,
    banner: session.banner,
    storeId: session.storeId,
    lastLoginAt: session.capturedAt,
  });

  const runId = db.startClipRun(accountRecord.id);
  const emit = options.onProgress ?? (() => {});
  const minDelayMs = options.minDelayMs ?? 350;
  const maxDelayMs = options.maxDelayMs ?? 900;
  const maxRetries = options.maxRetries ?? 3;

  let offersSeen = 0;
  let newlyClipped = 0;
  let alreadyClipped = 0;
  let failed = 0;
  let snapshotsRecorded = 0;

  try {
    emit({ phase: "fetching", message: `Fetching offers for ${options.accountName} (${session.banner})...` });
    const fetched = await adapter.fetchOffers(session);
    session = fetched.updatedSession;
    saveSession(sessionPath, session);

    const now = new Date().toISOString();
    offersSeen = fetched.offers.length;

    const toClip: NormalizedOffer[] = [];
    for (const offer of fetched.offers) {
      db.upsertOffer(accountRecord.id, offer, now);
      if (db.recordPriceSnapshot(offer, now)) {
        snapshotsRecorded++;
      }
      if (offer.clipped) {
        alreadyClipped++;
      } else {
        toClip.push(offer);
      }
    }

    const targets = options.limit && options.limit > 0 ? toClip.slice(0, options.limit) : toClip;

    if (options.dryRun) {
      db.finishClipRun(runId, {
        offersSeen,
        newlyClipped: 0,
        alreadyClipped,
        failed: 0,
        status: "dry-run",
      });
      emit({
        phase: "done",
        message: `Dry run complete: ${offersSeen} offers seen (${alreadyClipped} already clipped, ${targets.length} unclipped).`,
        offersSeen,
        clippedSoFar: 0,
        totalToClip: targets.length,
        failed: 0,
      });
      return {
        accountName: options.accountName,
        banner: session.banner,
        offersSeen,
        newlyClipped: 0,
        alreadyClipped,
        failed: 0,
        snapshotsRecorded,
        status: "dry-run",
      };
    }

    for (let i = 0; i < targets.length; i++) {
      const offer = targets[i];
      let attempt = 0;
      let succeeded = false;

      while (attempt <= maxRetries) {
        try {
          const clipRes = await adapter.clipOffer(session, offer);
          session = clipRes.updatedSession;
          db.markOfferClipped(accountRecord.id, offer.offerId);
          newlyClipped++;
          succeeded = true;
          break;
        } catch (err) {
          if (err instanceof SessionExpiredError) {
            throw err;
          }
          if (err instanceof RateLimitError && attempt < maxRetries) {
            attempt++;
            const backoff = err.retryAfterMs * attempt;
            emit({
              phase: "clipping",
              message: `Rate limited on ${offer.offerId}; waiting ${Math.round(backoff / 1000)}s (retry ${attempt}/${maxRetries})...`,
              offersSeen,
              clippedSoFar: newlyClipped,
              totalToClip: targets.length,
              failed,
            });
            await sleep(backoff);
            continue;
          }
          failed++;
          break;
        }
      }

      if (succeeded && newlyClipped % 10 === 0) {
        saveSession(sessionPath, session);
      }

      emit({
        phase: "clipping",
        message: `Clipping ${i + 1}/${targets.length}: ${offer.title}`,
        offersSeen,
        clippedSoFar: newlyClipped,
        totalToClip: targets.length,
        failed,
      });

      if (i < targets.length - 1 && maxDelayMs > 0) {
        await sleep(jitter(minDelayMs, maxDelayMs));
      }
    }

    saveSession(sessionPath, session);
    const finishedAt = new Date().toISOString();
    const status = failed > 0 ? "partial" : "success";
    db.finishClipRun(runId, {
      offersSeen,
      newlyClipped,
      alreadyClipped,
      failed,
      status,
      finishedAt,
    });
    db.updateAccountLastClip(accountRecord.id, finishedAt);

    emit({
      phase: "done",
      message: `Done: ${newlyClipped} newly clipped, ${alreadyClipped} already clipped, ${failed} failed.`,
      offersSeen,
      clippedSoFar: newlyClipped,
      totalToClip: targets.length,
      failed,
    });

    return {
      accountName: options.accountName,
      banner: session.banner,
      offersSeen,
      newlyClipped,
      alreadyClipped,
      failed,
      snapshotsRecorded,
      status,
    };
  } catch (err) {
    if (err instanceof SessionExpiredError && err.session) {
      session = err.session;
    }
    try {
      saveSession(sessionPath, session);
    } catch {
      // Keep the original run error if persisting the session fails.
    }
    const isExpired = err instanceof SessionExpiredError;
    const message = err instanceof Error ? err.message : String(err);
    db.finishClipRun(runId, {
      offersSeen,
      newlyClipped,
      alreadyClipped,
      failed,
      status: isExpired ? "expired" : "error",
      errorMessage: message,
    });
    emit({ phase: "error", message });
    return {
      accountName: options.accountName,
      banner: session.banner,
      offersSeen,
      newlyClipped,
      alreadyClipped,
      failed,
      snapshotsRecorded,
      status: isExpired ? "expired" : "error",
      errorMessage: message,
    };
  }
}
