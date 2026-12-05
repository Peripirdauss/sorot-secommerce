const crypto = require('crypto');

const SESSION_COOKIE_NAME = 'sorot_session';
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 14; // 14 days

function getGoogleClientId() {
  return (process.env.GOOGLE_CLIENT_ID || '').trim();
}

function isGoogleAuthEnabled() {
  return Boolean(getGoogleClientId());
}

function isLoginRequired() {
  const explicit = String(process.env.REQUIRE_LOGIN || process.env.REQUIRE_GOOGLE_LOGIN || 'false')
    .trim()
    .toLowerCase();
  return explicit === 'true';
}

function hashPassword(password) {
  const pwd = String(password || '');
  if (pwd.length < 6) {
    throw new Error('Password minimal 6 karakter');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pwd, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  try {
    const pwd = String(password || '');
    const parts = String(storedHash || '').split(':');
    if (parts.length !== 2) return false;
    const [salt, expectedHex] = parts;
    const derived = crypto.scryptSync(pwd, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (e) {
    return false;
  }
}

function getAuthSecret() {
  const explicit = (process.env.AUTH_SECRET || '').trim();
  if (explicit) return explicit;
  const fallbackSeed = (process.env.ADMIN_SECRET_CODE || 'sorot-default-secret').trim();
  return crypto.createHash('sha256').update(`sorot-auth::${fallbackSeed}`).digest('hex');
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signSessionToken(userPayload, ttlSec = DEFAULT_SESSION_TTL_SEC) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    email: String(userPayload.email || '').trim().toLowerCase(),
    name: userPayload.name || '',
    picture: userPayload.picture || '',
    sub: userPayload.sub || '',
    iat: nowSec,
    exp: nowSec + ttlSec
  };

  const encodedHeader = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const data = `${encodedHeader}.${encodedPayload}`;
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', getAuthSecret()).update(data).digest()
  );
  return `${data}.${sig}`;
}

function verifySessionToken(token) {
  try {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [encodedHeader, encodedPayload, sig] = parts;
    const data = `${encodedHeader}.${encodedPayload}`;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', getAuthSecret()).update(data).digest()
    );

    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    if (!payload || !payload.email) return null;
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) {
      return null;
    }
    return payload;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers?.cookie || '';
  const map = {};
  if (!header) return map;
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      try {
        map[k] = decodeURIComponent(v);
      } catch (e) {
        map[k] = v;
      }
    }
  });
  return map;
}

function extractSessionFromRequest(req) {
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearerTok = authHeader.slice(7).trim();
    const verified = verifySessionToken(bearerTok);
    if (verified) return verified;
  }

  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    const verified = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    if (verified) return verified;
  }
  return null;
}

function setSessionCookie(res, req, token) {
  const isHttps =
    req.headers?.['x-forwarded-proto'] === 'https' ||
    Boolean(req.socket?.encrypted);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${DEFAULT_SESSION_TTL_SEC}`
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res, req) {
  const isHttps =
    req.headers?.['x-forwarded-proto'] === 'https' ||
    Boolean(req.socket?.encrypted);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

/**
 * Verifies a Google Identity Services ID token via Google's official tokeninfo endpoint.
 */
async function verifyGoogleIdToken(idToken) {
  const clientId = getGoogleClientId();
  if (!clientId) {
    throw new Error('GOOGLE_CLIENT_ID belum dikonfigurasi di server');
  }
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Google credential token tidak valid');
  }

  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
  );
  const data = await res.json().catch(() => ({}));

  if (!res.ok || data.error_description || data.error) {
    throw new Error(data.error_description || data.error || 'Token Google tidak valid');
  }

  if (data.aud !== clientId) {
    throw new Error('Google Client ID tidak cocok (audience mismatch)');
  }

  const emailVerified = data.email_verified === true || data.email_verified === 'true';
  if (!data.email || !emailVerified) {
    throw new Error('Akun Google belum terverifikasi emailnya');
  }

  const exp = parseInt(data.exp, 10) || 0;
  if (exp && Math.floor(Date.now() / 1000) > exp) {
    throw new Error('Sesi Google token sudah kedaluwarsa, silakan login ulang');
  }

  return {
    email: String(data.email).trim().toLowerCase(),
    name: data.name || data.email.split('@')[0],
    picture: data.picture || '',
    sub: data.sub || ''
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  getGoogleClientId,
  isGoogleAuthEnabled,
  isLoginRequired,
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
  extractSessionFromRequest,
  setSessionCookie,
  clearSessionCookie,
  verifyGoogleIdToken
};
