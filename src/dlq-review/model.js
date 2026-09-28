const { createHash } = require('node:crypto');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const schema = require('./analysis.schema.json');

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);
const systemFields = new Set(['_rid', '_self', '_etag', '_attachments', '_ts']);

class ReviewError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function documentOnly(record) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !systemFields.has(key)));
}

function analysisId(queueId, sequenceNumber) {
  return createHash('sha256').update(`${queueId}\n${sequenceNumber}`).digest('hex');
}

function bodyHash(body) {
  if (!Buffer.isBuffer(body) && typeof body !== 'string') {
    throw new ReviewError(409, 'This message body type is not supported. Refer it for manual review.');
  }
  return createHash('sha256').update(body).digest('hex');
}

function messageBodyType(message) {
  const type = message._rawAmqpMessage?.bodyType;
  if ((type === 'data' && Buffer.isBuffer(message.body)) ||
      (type === 'value' && (typeof message.body === 'string' || Buffer.isBuffer(message.body)))) return type;
  throw new ReviewError(409, 'This AMQP body type is not supported. Refer the message for manual review.');
}

function validateAnalysis(record, config) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new ReviewError(422, 'The analysis must be a JSON object.');
  }
  const analysis = documentOnly(record);
  if (!validate(analysis)) {
    throw new ReviewError(422, 'The analysis does not match the version 1.0 JSON schema.');
  }
  const { source } = analysis;
  const queueId = `${source.namespace}/${source.queue}`;
  const analysedAt = Date.parse(analysis.analysedAtUtc);
  const expiresAt = Date.parse(analysis.expiresAtUtc);
  if (queueId !== config.queueId || analysis.queueId !== queueId ||
      analysis.id !== analysisId(queueId, source.sequenceNumber) ||
      BigInt(source.sequenceNumber) > 9223372036854775807n ||
      expiresAt <= analysedAt || expiresAt - analysedAt > 86400000) {
    throw new ReviewError(422, 'The analysis scope, identity or validity period is invalid.');
  }
  return analysis;
}

function releaseBlock(analysis, release, now = Date.now()) {
  if (release) return 'A release attempt already exists. Do not retry; check its audit record.';
  if (Date.parse(analysis.expiresAtUtc) <= now || Date.parse(analysis.analysedAtUtc) > now + 60000) {
    return 'This analysis is expired or dated in the future. Refer it for a fresh human review.';
  }
  if (analysis.recommendedAction !== 'retry') {
    return 'This message needs investigation, not release. Refer it to the service owner.';
  }
  return null;
}

function readConfig(env = process.env) {
  const mode = env.DLQ_MODE || 'azure';
  if (!['mock', 'azure'].includes(mode)) throw new Error('DLQ_MODE must be azure or mock.');
  if (mode === 'mock' && env.CONTAINER_APP_NAME) {
    throw new Error('Mock mode is local-only and cannot run in Azure Container Apps.');
  }
  const namespace = mode === 'mock' ? 'mock.servicebus.windows.net' : env.SERVICEBUS_NAMESPACE;
  const queue = mode === 'mock' ? 'biscuit-orders' : env.SERVICEBUS_QUEUE;
  if (!/^[a-z0-9-]+\.servicebus\.windows\.net$/.test(namespace || '') ||
      !/^[a-z0-9][a-z0-9._-]{0,259}$/.test(queue || '')) {
    throw new Error('A supported Service Bus namespace and queue are required.');
  }
  if (mode === 'azure' && (!env.COSMOS_ENDPOINT || !env.COSMOS_DATABASE)) {
    throw new Error('COSMOS_ENDPOINT and COSMOS_DATABASE are required.');
  }
  const demoReadOnly = mode === 'azure' && env.DLQ_DEMO_READ_ONLY === 'true';
  return {
    mode, namespace, queue, queueId: `${namespace}/${queue}`, demoReadOnly,
    cosmosEndpoint: env.COSMOS_ENDPOINT,
    cosmosDatabase: env.COSMOS_DATABASE,
    analysisContainer: env.COSMOS_ANALYSIS_CONTAINER || 'analyses',
    releaseContainer: env.COSMOS_RELEASE_CONTAINER || 'releases',
    tenantId: env.AZURE_TENANT_ID || '',
    clientId: env.DLQ_AUTH_CLIENT_ID || '',
    platformAuth: Boolean(env.CONTAINER_APP_NAME) && env.DLQ_PLATFORM_AUTH === 'true',
    operatorIds: (env.DLQ_OPERATOR_OBJECT_IDS || '').split(',').map(s => s.trim()).filter(Boolean),
    releaseEnabled: !demoReadOnly && (mode === 'mock' || env.DLQ_RELEASE_ENABLED === 'true')
  };
}

module.exports = { ReviewError, analysisId, bodyHash, documentOnly, messageBodyType, readConfig, releaseBlock, validateAnalysis };
