const express = require('express');
const nunjucks = require('nunjucks');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createAuthorizer, createCsrf } = require('./auth');
const { ReviewError, releaseBlock } = require('./model');

function createApp({ config, store, release, authorize = createAuthorizer(config), csrf = createCsrf(), logger = console }) {
  const app = express();
  const views = path.join(__dirname, 'views');
  const govuk = path.join(path.dirname(require.resolve('govuk-frontend/package.json')), 'dist');
  app.disable('x-powered-by');
  app.set('view engine', 'njk');
  nunjucks.configure([views, govuk], { autoescape: true, express: app });
  app.use((request, response, next) => {
    const nonce = randomBytes(16).toString('base64');
    response.locals = { ...response.locals, nonce, mock: config.mode === 'mock', demoReadOnly: config.demoReadOnly, serviceName: 'Review failed messages' };
    response.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
    });
    next();
  });
  app.use('/assets', express.static(path.join(govuk, 'govuk', 'assets')));
  app.get('/stylesheets/govuk-frontend.min.css', (request, response) => response.sendFile(path.join(govuk, 'govuk', 'govuk-frontend.min.css')));
  app.get('/javascripts/govuk-frontend.min.js', (request, response) => response.sendFile(path.join(govuk, 'govuk', 'govuk-frontend.min.js')));
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 10 }));
  app.get('/health/live', (request, response) => response.json({ status: 'alive' }));
  app.get('/health/ready', async (request, response) => {
    try {
      await store.ready();
      response.json({ status: 'ready', mode: config.mode });
    } catch (error) {
      logger.error({ event: 'dlq_readiness_failed', code: error.code || error.name });
      response.status(503).json({ status: 'unavailable' });
    }
  });

  app.use(async (request, response, next) => {
    request.actor = await authorize(request);
    next();
  });
  app.param('id', (request, response, next, id) => {
    if (!/^[a-f0-9]{64}$/.test(id)) return next(new ReviewError(404, 'This analysis was not found.'));
    next();
  });
  app.get('/', async (request, response) => {
    const cursor = request.query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 16000)) {
      throw new ReviewError(400, 'The page link is invalid. Return to the first page.');
    }
    const page = await store.list(cursor);
    response.render('index', {
      ...page, queueId: config.queueId,
      nextUrl: page.next ? `/?cursor=${encodeURIComponent(page.next)}` : null
    });
  });
  app.get('/messages/:id', async (request, response) => {
    const { analysis, release: audit } = await store.get(request.params.id);
    response.render('message', {
      analysis, audit,
      blocked: config.demoReadOnly ? 'This public demo is read-only. Messages cannot be released.' :
        !config.releaseEnabled ? 'Live message release is disabled by the deployment owner.' : releaseBlock(analysis, audit),
      csrf: config.demoReadOnly ? null : csrf.issue(request.actor, analysis.id)
    });
  });
  app.post('/messages/:id/release', async (request, response) => {
    if (config.demoReadOnly) {
      throw new ReviewError(403, 'This public demo is read-only. Messages cannot be released.');
    }
    if (!request.is('application/x-www-form-urlencoded')) {
      throw new ReviewError(415, 'Use the review page confirmation form to release a message.');
    }
    const origin = request.get('origin');
    let sameOrigin = false;
    try {
      const parsed = new URL(origin);
      sameOrigin = parsed.host === request.get('host') &&
        parsed.protocol === (config.mode === 'mock' ? 'http:' : 'https:');
    } catch {
      // Missing/malformed Origin is not acceptable for the browser-only release form.
    }
    if (!sameOrigin || !csrf.verify(request.body?.csrf, request.actor, request.params.id)) {
      throw new ReviewError(403, 'This form has expired or could not be verified. Reload the review page.');
    }
    const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
    const reasonError = reason.length < 10 || reason.length > 500 ? 'Enter a reason between 10 and 500 characters.' : null;
    const confirmError = request.body.confirm !== 'yes' ? 'Confirm that you have checked every prerequisite and approve this release.' : null;
    if (reasonError || confirmError) {
      const { analysis, release: audit } = await store.get(request.params.id);
      return response.status(400).render('message', {
        analysis, audit, reason, csrf: csrf.issue(request.actor, analysis.id),
        blocked: !config.releaseEnabled ? 'Live message release is disabled by the deployment owner.' : releaseBlock(analysis, audit),
        reasonError, confirmError,
        formErrors: [
          ...(reasonError ? [{ text: reasonError, href: '#reason' }] : []),
          ...(confirmError ? [{ text: confirmError, href: '#confirm' }] : [])
        ]
      });
    }
    await release(request.params.id, request.actor, reason);
    response.redirect(303, `/messages/${request.params.id}`);
  });
  app.use((request, response) => {
    response.status(404).render('error', { message: 'This page was not found.' });
  });
  app.use((error, request, response, next) => {
    logger.error({ event: 'dlq_request_failed', code: error.code || error.name, status: error.status || 503 });
    if (response.headersSent) return next(error);
    const status = error instanceof ReviewError ? error.status :
      error.type === 'entity.too.large' ? 413 : 503;
    response.status(status).render('error', {
      message: error instanceof ReviewError ? error.message : 'The service is unavailable. No release is confirmed by this page. Check the audit record before trying again.'
    });
  });
  return app;
}

module.exports = { createApp };
