const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { ReviewError } = require('./model');

function createAuthorizer(config) {
  return async request => {
    if (config.demoReadOnly) {
      if (!['GET', 'HEAD'].includes(request.method)) {
        throw new ReviewError(403, 'This public demo is read-only. Messages cannot be released.');
      }
      return null;
    }
    if (config.mode === 'mock') return 'local-demo-operator';
    if (!config.platformAuth || !config.clientId || !config.tenantId || !config.operatorIds.length) {
      throw new ReviewError(503, 'Operator sign-in is not configured. Ask the deployment owner to configure Microsoft Entra ID.');
    }
    // Only trust this header behind the enforced Container Apps Easy Auth boundary.
    // Easy Auth validates the token and replaces externally supplied identity headers.
    const encoded = request.get('x-ms-client-principal');
    if (!encoded || encoded.length > 32768) throw new ReviewError(401, 'Sign in with your authorised operator account.');
    let principal;
    try {
      principal = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    } catch {
      throw new ReviewError(401, 'Your sign-in could not be verified. Sign in again.');
    }
    if (principal?.auth_typ !== 'aad' || !Array.isArray(principal.claims)) {
      throw new ReviewError(401, 'Your sign-in could not be verified. Sign in again.');
    }
    const claim = (...types) => principal.claims.find(item => types.includes(item.typ))?.val;
    const oid = claim('oid', 'http://schemas.microsoft.com/identity/claims/objectidentifier');
    const tid = claim('tid', 'http://schemas.microsoft.com/identity/claims/tenantid');
    if (tid !== config.tenantId || claim('idtyp') === 'app' || !config.operatorIds.includes(oid)) {
      throw new ReviewError(403, 'Your account is not authorised to review or release messages.');
    }
    return oid;
  };
}

function createCsrf(secret = randomBytes(32), now = () => Date.now()) {
  function signature(payload) {
    return createHmac('sha256', secret).update(payload).digest('hex');
  }
  return {
    issue(actor, id) {
      const payload = Buffer.from(JSON.stringify({ actor, id, expires: now() + 600000 })).toString('base64url');
      return `${payload}.${signature(payload)}`;
    },
    verify(token, actor, id) {
      if (typeof token !== 'string' || token.length > 2048) return false;
      const [payload, mac, extra] = token.split('.');
      if (extra || !/^[a-f0-9]{64}$/.test(mac || '')) return false;
      if (!timingSafeEqual(Buffer.from(mac), Buffer.from(signature(payload)))) return false;
      let data;
      try {
        data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      } catch {
        return false;
      }
      return data.actor === actor && data.id === id && data.expires > now();
    }
  };
}

module.exports = { createAuthorizer, createCsrf };
