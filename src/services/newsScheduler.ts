import prisma from '../config/db';
import { env } from '../config/env';
import { HOUR_MS } from '../lib/dailyClock';
import { startNewsIngest } from './newsIngest';

/// How often the collector asks whether it is due. A setting changed in the
/// console takes effect within this window, without a restart.
const CHECK_INTERVAL_MS = 15 * 60_000;

/**
 * Runs the news collector inside the API process on the interval the admin
 * console sets (1–24 hours, or paused).
 *
 * The project deploys as a single `api` container, so an in-process timer needs
 * no cron host and no extra credentials. The run itself is not awaited: it is
 * throttled by design, reports through the log, and shares one single-flight
 * guard with the manual ADMIN route so the two can never overlap.
 *
 * Due-ness is decided from the newest ingested row rather than from a timer that
 * was armed at boot: a setting changed in the console, a restart, and a failed
 * run all converge on "is there a fresh story?" instead of each holding its own
 * idea of the schedule.
 */
export function startNewsScheduler(): void {
  if (!env.NEWS_INGEST_ENABLED || env.NODE_ENV === 'test') return;

  /// When the collector last ran, whatever it found. Due-ness cannot be judged
  /// from the newest story alone: a crawl that finds nothing new leaves that
  /// timestamp untouched, and once it is older than the interval every check
  /// reads "due" — so a quiet feed was crawled every fifteen minutes instead of
  /// once a day.
  let lastAttemptAt = 0;

  const tick = async (): Promise<void> => {
    try {
      const settings = await prisma.platformSetting.findUnique({
        where: { id: 'singleton' },
      });
      const enabled = settings?.collectionEnabled ?? true;
      const intervalHours = settings?.collectionIntervalHours ?? 24;

      if (enabled) {
        const newest = await prisma.newsItem.findFirst({
          // Only ingested rows count as evidence of a refresh. An expert draft
          // written this morning says nothing about whether feeds were read.
          where: { externalId: { not: null } },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });

        // A source's own last run is evidence too: it survives a restart and
        // covers the case where every feed was empty.
        const lastSourceRun = await prisma.newsSource.findFirst({
          where: { lastRunAt: { not: null } },
          orderBy: { lastRunAt: 'desc' },
          select: { lastRunAt: true },
        });

        const lastEvidence = Math.max(
          newest?.createdAt.getTime() ?? 0,
          lastSourceRun?.lastRunAt?.getTime() ?? 0,
          lastAttemptAt,
        );

        const due = Date.now() - intervalHours * HOUR_MS;
        const stale = lastEvidence < due;
        if (stale) {
          // Recorded before the run, not after: a crawl that finds nothing still
          // counts as the attempt for this interval.
          lastAttemptAt = Date.now();
          if (!startNewsIngest('scheduled')) {
            console.log('[news] ingest already running; skipped (scheduled)');
          }
        }
      }
    } catch (error) {
      console.error(
        '[news] schedule check skipped:',
        error instanceof Error ? error.message : error,
      );
    }

    // Never hold the process open just for the timer; the HTTP server does that.
    setTimeout(() => void tick(), CHECK_INTERVAL_MS).unref();
  };

  void tick();
}
