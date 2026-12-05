import { createApp } from './app';
import { loadConfig } from './config';
import { startScheduler } from './scheduler';
import { clientAddress, MAX_BODY } from './security';

process.umask(0o077);
const config = loadConfig();
const app = createApp(config.databasePath, config);
const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: MAX_BODY,
  idleTimeout: 30,
  fetch: (request, server) =>
    app.fetch(
      request,
      clientAddress(
        request,
        server.requestIP(request)?.address ?? 'unknown',
        config.trustProxy
      )
    ),
  error: () => Response.json({ error: 'Server error' }, { status: 500 }),
});
const stopScheduler = startScheduler(app);
// Outside calendars (.ics links) refresh every 15 minutes, a few at a time.
let refreshing = false;
const subsTimer = setInterval(() => {
  if (refreshing) return;
  refreshing = true;
  app.subs
    .refreshDue()
    .catch(() => console.error('Calendar refresh failed'))
    .finally(() => (refreshing = false));
}, 60_000);
subsTimer.unref();
console.log(`2duServer listening on ${server.url}`);
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  stopScheduler();
  clearInterval(subsTimer);
  const timeout = setTimeout(() => process.exit(1), 10_000);
  timeout.unref();
  await server.stop();
  app.db.close();
  clearTimeout(timeout);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
