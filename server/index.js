import express from 'express';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { config, ROOT } from './config.js';
import { openDb } from './db/index.js';
import { sessionMiddleware, csrfGuard } from './auth/auth.js';
import { apiRouter } from './routes/api.js';
import { startScheduler, thresholdAlerts } from './scheduler.js';
import { setAsideDemoData } from './setup/demoGuard.js';

setAsideDemoData();
openDb();
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (!req.path.startsWith('/sandbox/')) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  }
  if (config.security.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

if (config.demoMode) {
  const { sandboxRouter } = await import('./sandbox/routes.js');
  app.use('/sandbox', sandboxRouter());
}
app.use(sessionMiddleware);
app.use(csrfGuard);
app.use('/api', apiRouter());
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: 0 }));

app.use((err, req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[error]', req.method, req.path, err);
  res.status(status).json({ error: status >= 500 ? 'Internal error' : err.message });
});

const server = config.security.tls.certFile
  ? https.createServer({ cert: fs.readFileSync(config.security.tls.certFile), key: fs.readFileSync(config.security.tls.keyFile) }, app)
  : app;

const listener = server.listen(config.port, async () => {
  console.log(`AI CSR listening on ${config.publicUrl}${config.demoMode ? '  [DEMO MODE — sandbox data]' : ''}`);
  if (config.demoMode) {
    const { bootstrapDemo } = await import('./sandbox/bootstrap.js');
    await bootstrapDemo();
    thresholdAlerts();
  } else {
    const { firstRun } = await import('./setup/firstRun.js');
    firstRun();
  }
  startScheduler();
});

export { app, listener };
