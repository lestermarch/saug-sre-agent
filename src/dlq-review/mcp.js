const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } = require('@modelcontextprotocol/sdk/types.js');
const { ReviewError, validateAnalysis } = require('./model');
const { peek } = require('./evidence');
const schema = require('./analysis.schema.json');

const OBSERVATION_TTL = 10 * 60 * 1000;
const SESSION_TTL = 15 * 60 * 1000;
const MAX_SESSIONS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_REASON = new Set(['DemoDependencyUnavailable', 'MaxDeliveryCountExceeded', 'TTLExpiredException']);
const PUBLIC_DEMO_POLICY = Object.freeze({
  summary: 'This synthetic message is in the dead-letter queue. Metadata alone does not establish the cause or whether retrying is safe.',
  category: 'unknown',
  evidence: ['The restricted peek tool observed this exact synthetic message in the configured dead-letter queue.'],
  recommendedAction: 'review',
  prerequisites: ['An authorised human must verify the consumer, dependency recovery and business validity before considering release.'],
  agentName: 'Service Bus DLQ Analyst',
  maxConfidence: 0.5
});

function readMcpConfig(env = process.env) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(env.DLQ_MCP_API_KEY || '') ||
      env.DLQ_MCP_API_KEY.startsWith('VALIDATION-ONLY')) {
    throw new Error('DLQ_MCP_API_KEY must be a high-entropy base64url credential of at least 43 characters.');
  }
  if (env.CONTAINER_APP_NAME && !/^[a-z0-9.-]+$/.test(env.DLQ_MCP_HOST || '')) {
    throw new Error('DLQ_MCP_HOST must contain the deployed hostname.');
  }
  return { apiKey: env.DLQ_MCP_API_KEY, allowedHost: env.DLQ_MCP_HOST };
}

function createMcpApp({ config, apiKey, allowedHost, bus, analyses, now = Date.now, logger = console }) {
  readMcpConfig({ DLQ_MCP_API_KEY: apiKey });
  const app = express();
  app.disable('x-powered-by');
  const expectedKey = createHash('sha256').update(`Bearer ${apiKey}`).digest();
  const sessions = new Map();
  let pendingSessions = 0;
  let activeOperations = 0;
  let requestWindow = now();
  let requestCount = 0;

  function log(event, code) {
    // Never log request arguments, message metadata, credentials or SDK error objects.
    logger.info(JSON.stringify({ event, code }));
  }
  function toolError(error) {
    const status = error instanceof ReviewError ? error.status : error.code === 409 ? 409 : 503;
    const message = error instanceof ReviewError ? error.message :
      status === 409 ? 'An analysis already exists. Nothing was replaced.' :
        'The dependency operation failed or its outcome is uncertain. Inspect service diagnostics before retrying.';
    log('dlq_mcp_tool_failed', status);
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
  function result(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
  }

  app.get('/health/live', (_req, res) => res.json({ status: 'live' }));
  app.get('/health/ready', (_req, res) => res.json({ status: 'ready', scope: 'transport-and-configuration' }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const received = createHash('sha256').update(req.get('authorization') || '').digest();
    if (!timingSafeEqual(expectedKey, received)) {
      return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'Authentication required.' });
    }
    if ((allowedHost && req.get('host') !== allowedHost) ||
        (req.get('origin') && req.get('origin') !== `https://${allowedHost}`)) {
      return res.status(403).json({ error: 'Host or Origin is not allowed.' });
    }
    if (now() - requestWindow >= 60000) {
      requestWindow = now();
      requestCount = 0;
    }
    if (++requestCount > 120) return res.status(429).set('Retry-After', '60').json({ error: 'Request limit reached.' });
    next();
  });
  app.get('/health/dependencies', async (_req, res) => {
    if (activeOperations >= 2) return res.status(429).json({ error: 'Dependency operation capacity reached.' });
    activeOperations++;
    try {
      await analyses.read({ abortSignal: AbortSignal.timeout(10000) });
      res.json({ status: 'ready', cosmosMetadata: 'accessible' });
    } catch {
      log('dlq_mcp_dependency_failed', 503);
      res.status(503).json({ error: 'Cosmos metadata is not accessible.' });
    } finally {
      activeOperations--;
    }
  });
  app.use(express.json({ limit: '72kb', strict: true }));

  async function createSession() {
    const state = { lastUsed: now(), busy: false, observation: null, lastPeek: null };
    const server = new Server({ name: 'dlq-analysis', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'PeekDlqEvidence',
          description: 'Peek at most 50 DLQ messages without locking or changing them. Public demo: only approved synthetic identities/reasons are returned. Evidence expires in ten minutes and is bound to this MCP session. Returns the required publicationPolicy.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
        },
        {
          name: 'PublishDlqAnalysis',
          description: 'Create one immutable analysis from evidence observed in this MCP session. Use exact publicationPolicy text, unknown/review, confidence <= 0.5, a UUID agent.runId, and expiry <= one hour. Rejects arbitrary prose while the UI is public. Never releases or settles messages.',
          inputSchema: schema,
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
        }
      ]
    }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      if (state.busy || activeOperations >= 2) return toolError(new ReviewError(429, 'A tool operation is already running. Wait before trying again.'));
      state.busy = true;
      activeOperations++;
      try {
        const args = request.params.arguments || {};
        if (request.params.name === 'PeekDlqEvidence') {
          if (Object.keys(args).length) throw new ReviewError(422, 'Peek accepts no arguments or destination overrides.');
          if (state.lastPeek !== null && now() - state.lastPeek < 30000) {
            throw new ReviewError(429, 'Peek is limited to once per thirty seconds per session.');
          }
          state.lastPeek = now();
          state.observation = null;
          const observation = await peek(bus, config, { abortSignal: AbortSignal.timeout(10000) });
          const messages = observation.messages.filter(item =>
            item.source.messageId.startsWith('demo-') &&
            UUID.test(item.source.messageId.slice(5)) &&
            SAFE_REASON.has(item.source.deadLetterReason));
          state.observation = {
            at: now(), runId: null,
            messages: new Map(messages.map(item => [item.id, item])),
            attempted: new Set()
          };
          log('dlq_mcp_peek', 200);
          return result({
            ...observation, messages,
            excludedCount: observation.messages.length - messages.length,
            evidenceExpiresAtUtc: new Date(state.observation.at + OBSERVATION_TTL).toISOString(),
            publicationPolicy: PUBLIC_DEMO_POLICY
          });
        }
        if (request.params.name !== 'PublishDlqAnalysis') throw new ReviewError(404, 'This tool is not available.');
        if (Buffer.byteLength(JSON.stringify(args)) > 65536 ||
            Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) {
          throw new ReviewError(422, 'The analysis exceeds 64 KiB or contains unsupported fields.');
        }
        const analysis = validateAnalysis(args, config);
        const observation = state.observation;
        const evidence = observation?.messages.get(analysis.id);
        if (!observation || now() - observation.at >= OBSERVATION_TTL ||
            !evidence || !isDeepStrictEqual(evidence.source, analysis.source)) {
          throw new ReviewError(422, 'Exact, unexpired evidence from this MCP session is required. Peek again after reconnecting.');
        }
        if (observation.attempted.has(analysis.id)) {
          throw new ReviewError(409, 'Publication was already attempted for this observation. Inspect the saved analysis before retrying.');
        }
        const analysedAt = Date.parse(analysis.analysedAtUtc);
        const expiresAt = Date.parse(analysis.expiresAtUtc);
        if (analysedAt < observation.at - 60000 || analysedAt > now() + 60000 ||
            expiresAt <= now() || expiresAt - analysedAt > 3600000) {
          throw new ReviewError(422, 'Publication timestamps must be current with a validity period no longer than one hour.');
        }
        if (!UUID.test(analysis.agent.runId) ||
            (observation.runId && observation.runId !== analysis.agent.runId)) {
          throw new ReviewError(422, 'Use one UUID investigation runId per observation.');
        }
        if (analysis.summary !== PUBLIC_DEMO_POLICY.summary ||
            analysis.category !== PUBLIC_DEMO_POLICY.category ||
            analysis.recommendedAction !== PUBLIC_DEMO_POLICY.recommendedAction ||
            analysis.confidence > PUBLIC_DEMO_POLICY.maxConfidence ||
            analysis.agent.name !== PUBLIC_DEMO_POLICY.agentName ||
            !isDeepStrictEqual(analysis.evidence, PUBLIC_DEMO_POLICY.evidence) ||
            !isDeepStrictEqual(analysis.prerequisites, PUBLIC_DEMO_POLICY.prerequisites)) {
          throw new ReviewError(422, 'Public-demo policy requires the exact approved metadata-only text, unknown/review and confidence <= 0.5.');
        }
        observation.runId = analysis.agent.runId;
        observation.attempted.add(analysis.id);
        await analyses.items.create(analysis, { abortSignal: AbortSignal.timeout(10000) });
        log('dlq_mcp_analysis_created', 201);
        return result({ analysisId: analysis.id, outcome: 'Analysis created. No message was changed.' });
      } catch (error) {
        return toolError(error);
      } finally {
        state.busy = false;
        activeOperations--;
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized: id => sessions.set(id, state)
    });
    state.transport = transport;
    state.server = server;
    await server.connect(transport);
    const onclose = transport.onclose;
    transport.onclose = () => {
      onclose?.();
      if (transport.sessionId) sessions.delete(transport.sessionId);
      state.observation = null;
    };
    return state;
  }

  async function expireSessions() {
    for (const [id, session] of sessions) {
      if (!session.busy && now() - session.lastUsed >= SESSION_TTL) {
        sessions.delete(id);
        await session.server.close();
      }
    }
  }
  app.all('/mcp', async (req, res) => {
    if (!['POST', 'GET', 'DELETE'].includes(req.method)) return res.status(405).set('Allow', 'POST, GET, DELETE').end();
    let session;
    try {
      await expireSessions();
      const id = req.get('mcp-session-id');
      if (id) {
        session = sessions.get(id);
        if (!session) return res.status(404).json({ error: 'MCP session expired. Initialise again and re-observe evidence.' });
      } else {
        if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
          return res.status(400).json({ error: 'Initialise an MCP session first.' });
        }
        if (sessions.size + pendingSessions >= MAX_SESSIONS) return res.status(429).json({ error: 'Session capacity reached.' });
        pendingSessions++;
        try {
          session = await createSession();
          await session.transport.handleRequest(req, res, req.body);
          if (!session.transport.sessionId) await session.server.close();
        } finally {
          pendingSessions--;
        }
        return;
      }
      session.lastUsed = now();
      await session.transport.handleRequest(req, res, req.body);
      if (!session.transport.sessionId) await session.server.close();
    } catch {
      log('dlq_mcp_transport_failed', 500);
      if (!res.headersSent) res.status(500).json({ error: 'MCP transport failed. Reconnect and re-observe evidence.' });
    }
  });
  app.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((error, _req, res, _next) => {
    const status = error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : 500;
    log('dlq_mcp_request_rejected', status);
    res.status(status).json({ error: 'Invalid or oversized request.' });
  });
  return { app, close: async () => {
    await Promise.all([...sessions.values()].map(session => session.server.close()));
    sessions.clear();
  } };
}

module.exports = { createMcpApp, readMcpConfig, PUBLIC_DEMO_POLICY, OBSERVATION_TTL };
