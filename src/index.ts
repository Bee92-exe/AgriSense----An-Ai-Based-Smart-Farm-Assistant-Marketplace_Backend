import { env } from './config/env';
import app from './app';
import prisma from './config/db';
import { reportCorpusHealth } from './lib/startupChecks';
import { startNewsScheduler } from './services/newsScheduler';
import { startAuctionScheduler } from './services/produceAuction';

const server = app.listen(env.PORT, () => {
  console.log(`AgriSense API listening on http://127.0.0.1:${env.PORT} (${env.NODE_ENV})`);
  // Krishi Barta refreshes itself once a day; a manual POST /api/news/ingest
  // still runs the same path on demand.
  startNewsScheduler();
  // Not awaited: a missing corpus must not delay or block the listener. It is
  // logged so the person who deployed a fresh environment finds out at boot
  // rather than from a farmer opening the crop-advice screen.
  void reportCorpusHealth();
});

// Auctions are sold a minute after the last bid, not on a request, so something
// has to tick while nobody is asking. It runs in-process: one API instance owns
// it today, and the conditional updates make a second instance harmless if the
// service is ever scaled out.
startAuctionScheduler();

async function shutdown(signal: string): Promise<void> {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
