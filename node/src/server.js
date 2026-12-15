require('dotenv').config({ quiet: true });

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const db = require('./db');
const redis = require('./redis');
const { logger, createHttpLogger } = require('./logger');

const app = express();

// Behind a reverse proxy (Render), req.ip (rate limits, login logs) is the proxy's address
// unless Express is told how many proxy hops to trust. Set TRUST_PROXY to the hop count
// (e.g. 1). TRUST_PROXY_HOPS is the older name render.yaml uses and is still read.
// Unset means no proxy: X-Forwarded-For is ignored, so a client cannot spoof its IP.
function parseTrustProxy(value) {
  if (value === undefined || value === '' || value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  throw new Error('TRUST_PROXY must be a number of proxy hops (e.g. 1) or unset');
}
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY || process.env.TRUST_PROXY_HOPS));
const PORT = Number(process.env.PORT) || 5100;
// On Render the site's own address is RENDER_EXTERNAL_URL, used when CLIENT_ORIGIN is not set.
const CLIENT_ORIGIN =
  process.env.CLIENT_ORIGIN || process.env.RENDER_EXTERNAL_URL || 'http://localhost:5175';

// ---------- Global middleware ----------
// First, so every response (including errors) carries X-Request-Id and gets logged.
app.use(createHttpLogger(logger));
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        // blob: is the product form's preview of photos picked but not yet uploaded.
        // The shop's sample photos come from Wikimedia Commons until PSP's own replace them.
        'img-src': ["'self'", 'data:', 'blob:', 'https://thumb.wikimedia.org', 'https://upload.wikimedia.org'],
      },
    },
  }),
);
app.use(cors({ origin: CLIENT_ORIGIN, credentials: true }));
app.use(express.json({ limit: '1mb' }));

// Product photos (local disk). Only files the API wrote are here, under random names.
// helmet defaults to same-origin resources; the web app is another origin.
app.use(
  '/uploads',
  express.static(require('./products/products.images').UPLOADS_ROOT, {
    index: false,
    dotfiles: 'deny',
    maxAge: '1d',
    setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
  }),
);

// ---------- Routes ----------
app.get('/api/health', async (req, res) => {
  let database = 'ok';
  try {
    await db.raw('select 1');
  } catch (err) {
    database = 'down';
  }

  // Redis only holds office sessions; the public shop works without it, so it is
  // reported but does not make the API unhealthy.
  let redisStatus = 'ok';
  try {
    await redis.client.ping();
  } catch (err) {
    redisStatus = 'down';
  }

  const healthy = database === 'ok';
  res.status(healthy ? 200 : 503).json({
    success: healthy,
    data: {
      api: 'ok',
      database,
      redis: redisStatus,
      // The audit consumer writes events to audit_logs. Like Redis, reported only.
      audit: require('./auth/event-bus').consumerStatus(),
      time: new Date().toISOString(),
    },
  });
});

// Feature routers
app.use('/api/auth', require('./auth/auth.routes'));
app.use('/api/shop', require('./shop/shop.routes'));
// Products, customers and orders first: the office router below requires the admin role for everything under /api/office.
app.use('/api/office/products', require('./products/products.routes'));
app.use('/api/office/customers', require('./customers/customers.routes'));
app.use('/api/office/orders', require('./orders/orders.routes'));
app.use('/api/office', require('./auth/auth.routes').officeRouter);

// ---------- 404 for unknown API routes ----------
app.use('/api', (req, res) => {
  res.status(404).json({
    success: false,
    error: { message: 'Route not found' },
  });
});

// ---------- Web app (production hosting) ----------
// When WEB_DIST_DIR points at the built web app (web/dist), the API serves it too,
// so the shop, the office and /api share one origin and the SameSite=Lax session
// cookie works. Locally the Vite dev server serves the web app instead.
if (process.env.WEB_DIST_DIR) {
  const path = require('path');
  const webDist = path.resolve(process.env.WEB_DIST_DIR);
  const indexHtml = path.join(webDist, 'index.html');

  // Built files have content hashes in their names, so they can be cached for good.
  app.use(
    '/assets',
    express.static(path.join(webDist, 'assets'), { index: false, immutable: true, maxAge: '1y', fallthrough: false }),
  );
  app.use(express.static(webDist, { index: false, dotfiles: 'deny' }));

  // Every other GET is a client-side route: react-router decides what to show.
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/uploads/')) return next();
    res.set('Cache-Control', 'no-cache');
    res.sendFile(indexHtml);
  });
}

// ---------- Central error handler ----------
// Express 5 forwards errors thrown in async handlers here automatically.
// Throw an error with a `status` (or `statusCode`) property to control the response code.
// The full error (stack included) goes to the log with the request ID; the client
// only ever sees the generic message for 5xx, unless the error sets `expose: true`
// because its message is known to be safe.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = err.status || err.statusCode || 500;

  // body-parser errors carry parser internals (token positions, limits); send fixed text.
  if (typeof err.type === 'string' && err.type.startsWith('entity.')) {
    const tooLarge = err.type === 'entity.too.large';
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      error: { message: tooLarge ? 'Request body too large' : 'Invalid request body' },
    });
  }

  if (status >= 500) {
    (req.log || logger).error({ err, reqId: req.id }, 'Unhandled error');
  }

  res.status(status).json({
    success: false,
    error: {
      message: status >= 500 && !err.expose ? 'Internal server error' : err.message,
      ...(status < 500 && err.code && { code: err.code }),
      ...(err.details && { details: err.details }),
    },
  });
}

app.use(errorHandler);

// ---------- Start / stop ----------
function start(port = PORT) {
  return new Promise((resolve, reject) => {
    // Express 5 also calls this callback when listening fails (e.g. port in use).
    const server = app.listen(port, (err) => {
      if (err) return reject(err);
      logger.info({ port: server.address().port }, 'PSP API listening');
      redis.connect();
      resolve(server);
    });
  });
}

// Stops accepting connections, waits for in-flight requests to finish,
// then closes the Redis client and the shared database pool.
async function stop(server) {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    logger.info('HTTP server closed');
  }
  await require('./auth/event-bus').stopConsumers();
  await redis.disconnect();
  await db.destroy();
  logger.info('Database pool closed');
}

// Only listen when run directly (npm start / npm run dev), not when imported by tests.
if (require.main === module) {
  start()
    .then((server) => {
      // Bus consumers run inside the API process (auth spec §5). Not in start(), so
      // tests that call start() do not open extra Redis connections.
      require('./audit').startAuditConsumer();

      let shuttingDown = false;
      function shutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info({ signal }, 'Shutting down');

        // A client holding a keep-alive socket open must not block shutdown forever.
        setTimeout(() => server.closeAllConnections(), 10000).unref();

        stop(server).then(
          () => process.exit(0),
          (err) => {
            logger.error({ err }, 'Shutdown failed');
            process.exit(1);
          },
        );
      }

      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch(async (err) => {
      logger.error({ err }, 'Startup failed');
      await redis.disconnect();
      await db.destroy();
      process.exit(1);
    });
}

module.exports = { app, start, stop, errorHandler };
