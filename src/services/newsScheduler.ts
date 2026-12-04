import prisma from '../config/db';
import { env } from '../config/env';
import { HOUR_MS, msUntilNextHour } from '../lib/dailyClock';
import { startNewsIngest } from './newsIngest';

/// If the newest row is younger than this, the startup catch-up leaves the
/// schedule alone. 20h rather than 24h so a restart just before the daily hour
/// does not skip a day.
const CATCH_UP_WINDOW_MS = 20 * HOUR_MS;

/**
 * Runs the Krishi Barta ingest once a day inside the API process.
 *
 * The project deploys as a single `api` container, so an in-process timer needs
 * no cron host and no extra credentials. The run itself is not awaited: it is
 * throttled by design, reports through the log, and shares one single-flight
 * guard with the manual ADMIN route so the two can never overlap.
 */
export function startNewsScheduler(): void {
  if (!env.NEWS_INGEST_ENABLED || env.NODE_ENV === 'test') return;

  const run = (reason: string): void => {
    if (!startNewsIngest(reason)) {
      console.log(`[news] ingest already running; skipped (${reason})`);
    }
  };

  const scheduleNext = (delayMs: number): void => {
    const timer = setTimeout(() => {
      run('scheduled');
      scheduleNext(msUntilNextHour(env.NEWS_INGEST_HOUR));
    }, delayMs);
    // Never hold the process open just for the timer; the HTTP server does that.
    timer.unref();
  };

  void (async () => {
    // A deploy must not leave Krishi Barta a day behind, so an empty or stale
    // table is filled immediately instead of waiting for tomorrow's hour.
    try {
      const newest = await prisma.newsItem.findFirst({
        // Only ingested rows count as evidence of a refresh. An expert draft
        // written this morning says nothing about whether the feeds were read,
        // and treating it as proof would skip the catch-up entirely.
        where: { externalId: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (!newest || Date.now() - newest.createdAt.getTime() > CATCH_UP_WINDOW_MS) {
        run('startup catch-up');
      }
    } catch (error) {
      console.error(
        '[news] startup catch-up skipped:',
        error instanceof Error ? error.message : error,
      );
    }

    const wait = msUntilNextHour(env.NEWS_INGEST_HOUR);
    console.log(`[news] next daily ingest in ${Math.round(wait / 60_000)} min`);
    scheduleNext(wait);
  })();
}
