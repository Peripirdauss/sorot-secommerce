// Use plain puppeteer instead of puppeteer-extra
const puppeteer = require("puppeteer");
const crypto = require("crypto");

// Load environment variables in development
if (process.env.NODE_ENV !== "production") {
  require('dotenv').config();
}

const pool = require("./pool");
const limiter = require("./limiter");
const db = require("./db");
const auth = require("./auth");

// Helper to determine client fingerprint (strictly sanitized against XSS/injection)
function getClientFingerprint(req) {
  const headerFp = req.headers['x-sorot-fingerprint'];
  if (headerFp && typeof headerFp === 'string') {
    const safe = headerFp.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
    if (safe) return safe;
  }

  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const firstIp = String(forwarded).split(',')[0].trim().replace(/[^a-zA-Z0-9.:_-]/g, '').slice(0, 64);
    if (firstIp) return firstIp;
  }

  const socketIp = req.socket?.remoteAddress;
  if (socketIp && socketIp !== '::1' && socketIp !== '127.0.0.1') {
    return String(socketIp).replace(/[^a-zA-Z0-9.:_-]/g, '').slice(0, 64) || 'local_browser_client';
  }

  return 'local_browser_client';
}

// Log environment info for debugging
console.log('Environment:', process.env.NODE_ENV);
console.log('Browserless Pool initialized with', pool.nodes.length, 'token node(s)');

async function delay(ms) {
  return new Promise(res => setTimeout(res, ms));
}

const ALLOWED_TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
  'm.tiktok.com'
]);

// Normalizes TikTok video URLs, accepts bare video IDs, and blocks non-TikTok URLs (anti-SSRF)
function normalizeTikTokUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let trimmed = rawUrl.trim();
  if (/^\d{15,22}$/.test(trimmed)) {
    return `https://www.tiktok.com/@creator/video/${trimmed}`;
  }
  if (/^(www\.|vm\.|vt\.|m\.)?tiktok\.com\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (!ALLOWED_TIKTOK_HOSTS.has(u.hostname.toLowerCase())) return '';
    return u.toString();
  } catch (e) {
    return '';
  }
}

const KNOWN_CREATOR_SAMPLES = {
  'mineralbotanica': [
    'https://www.tiktok.com/@mineralbotanica/video/7703890519725739285'
  ],
  'aerostreet': [
    'https://www.tiktok.com/@aerostreet/video/7345812901928374829'
  ],
  'tokopedia': [
    'https://www.tiktok.com/@tokopedia/video/7346129847192839102'
  ]
};

/**
 * Scrapes a single TikTok video using BrowserlessPool with automatic round-robin and fallback
 */
async function getTikTokData(url) {
  try {
    return await pool.executeWithFallback(async (node, { attempt, maxAttempts }) => {
      let browser;
      try {
        console.log(`Connecting to Browserless node ${node.id} (${node.maskedToken})...`);
        browser = await puppeteer.connect({
          browserWSEndpoint: node.wsEndpoint,
          timeout: 45000 // Responsive connect timeout to failover swiftly if token fails
        });
        console.log(`Successfully connected to ${node.id}`);

        const page = await browser.newPage();
        console.log(`[${node.id}] Page created, navigating to:`, url);

        // Viewport configuration (Browserless native stealth provides matched UA and client hints)
        await page.setViewport({ width: 1280, height: 800 });

        // Block media streaming to accelerate extraction speed
        try {
          await page.setRequestInterception(true);
          page.on('request', req => {
            if (['media', 'font'].includes(req.resourceType())) {
              req.abort();
            } else {
              req.continue();
            }
          });
        } catch (e) {}

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
        console.log(`[${node.id}] Page loaded, waiting for rehydration...`);
        await delay(2000);

        console.log(`[${node.id}] Extracting data...`);
        const mainData = await page.evaluate(() => {
          let jsonData = null;
          const universalScript = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
          if (universalScript && universalScript.textContent) {
            try {
              jsonData = JSON.parse(universalScript.textContent);
            } catch (e) {}
          }

          if (!jsonData) {
            const sigiScript = document.getElementById('SIGI_STATE') || document.getElementById('__NEXT_DATA__');
            if (sigiScript && sigiScript.textContent) {
              try {
                jsonData = JSON.parse(sigiScript.textContent);
              } catch (e) {}
            }
          }

          if (!jsonData) return { error: "No JSON rehydration data found on page" };

          try {
            const itemStruct = jsonData?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct || {};
            const statsV2 = itemStruct.statsV2 || {};
            const stats = itemStruct.stats || {};
            const authorStats = itemStruct.authorStats || {};
            const author = itemStruct.author || {};
            const shareMeta = jsonData?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.shareMeta || {};

            return {
              videoId: itemStruct.id || '',
              createdTime: itemStruct.createTime ? new Date(itemStruct.createTime * 1000).toLocaleString() : '',
              duration: itemStruct.music?.duration || itemStruct.video?.duration || 0,
              isCopyrighted: itemStruct.music?.isCopyrighted || false,
              musicId: itemStruct.music?.id || '',
              sound: itemStruct.music?.title || '',
              like: statsV2.diggCount || stats.diggCount || '0',
              share: statsV2.shareCount || stats.shareCount || '0',
              comments: statsV2.commentCount || stats.commentCount || '0',
              views: statsV2.playCount || stats.playCount || '0',
              saves: statsV2.collectCount || stats.collectCount || '0',
              repost: statsV2.repostCount || stats.repostCount || '0',
              followers: authorStats.followerCount || author.followerCount || 0,
              following: authorStats.followingCount || author.followingCount || 0,
              'like-account': authorStats.heartCount || authorStats.heart || 0,
              'video-count': authorStats.videoCount || 0,
              friends: authorStats.friendCount || 0,
              isAD: itemStruct.isAd || false,
              title: itemStruct.desc || shareMeta.title || '',
              description: shareMeta.desc || itemStruct.desc || '',
              authorUniqueId: author.uniqueId || '',
              authorNickname: author.nickname || '',
              authorAvatar: author.avatarLarger || author.avatarMedium || author.avatarThumb || '',
              authorSignature: author.signature || '',
              authorVerified: Boolean(author.verified),
              cover: itemStruct.video?.cover || itemStruct.video?.originCover || '',
              dynamicCover: itemStruct.video?.dynamicCover || '',
              originCover: itemStruct.video?.originCover || '',
              videoRatio: itemStruct.video?.ratio || '',
              videoWidth: itemStruct.video?.width || 0,
              videoHeight: itemStruct.video?.height || 0,
              videoUrl: `https://www.tiktok.com/@${author.uniqueId || 'video'}/video/${itemStruct.id || ''}`
            };
          } catch (e) {
            return { error: "Failed to parse video item: " + e.message };
          }
        });

        await page.close();

        if (mainData.error) {
          throw new Error(mainData.error);
        }

        console.log(`[${node.id}] Data extracted successfully:`, Object.keys(mainData).join(', '));
        return mainData;
      } finally {
        if (browser) {
          try {
            await browser.disconnect();
            console.log(`[${node.id}] Browser disconnected`);
          } catch (disconnectErr) {
            console.error(`[${node.id}] Error disconnecting browser:`, disconnectErr.message);
          }
        }
      }
    }, { url, job: 'video-extraction' });
  } catch (error) {
    console.error('Final error during video scraping after all pool retries:', error.message);
    return { url, error: error.message };
  }
}

/**
 * Extract latest video links from creator profile using BrowserlessPool with round-robin and fallback
 */
async function getTikTokUserVideos(username) {
  let cleanUser = (username || '').trim();
  if (cleanUser.includes('tiktok.com/@')) {
    cleanUser = cleanUser.split('tiktok.com/@')[1].split('/')[0].split('?')[0];
  } else if (cleanUser.includes('tiktok.com/')) {
    cleanUser = cleanUser.split('tiktok.com/')[1].split('/')[0].split('?')[0];
  }
  cleanUser = cleanUser.replace(/@+/g, '').trim();

  const profileUrl = `https://www.tiktok.com/@${cleanUser}`;
  const sampleVideos = KNOWN_CREATOR_SAMPLES[cleanUser.toLowerCase()] || [];

  try {
    return await pool.executeWithFallback(async (node, { attempt }) => {
      let browser;
      try {
        console.log(`Connecting to Browserless node ${node.id} (${node.maskedToken}) for profile: ${profileUrl}`);
        browser = await puppeteer.connect({
          browserWSEndpoint: node.wsEndpoint,
          timeout: 45000
        });

        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 900 });

        // Let Browserless native stealth handle UA and fingerprinting
        try {
          await page.goto(profileUrl, { waitUntil: 'networkidle2', timeout: 35000 });
        } catch (e) {
          await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        }
        await delay(3500);

        const profileData = await page.evaluate((uname) => {
          let stats = {};
          let statsV2 = {};
          let user = {};

          const universalScript = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
          if (universalScript && universalScript.textContent) {
            try {
              const json = JSON.parse(universalScript.textContent);
              const detail = json?.['__DEFAULT_SCOPE__']?.['webapp.user-detail'] || {};
              const userInfo = detail.userInfo || {};
              stats = userInfo.stats || {};
              statsV2 = userInfo.statsV2 || {};
              user = userInfo.user || {};
            } catch (e) {}
          }

          // Extract all video cards directly from profile DOM
          const links = Array.from(document.querySelectorAll('a[href*="/video/"]'));
          const seen = new Set();
          const videoItems = [];

          for (const a of links) {
            const href = (a.href || '').split('?')[0];
            if (!href.includes('/video/') || seen.has(href)) continue;
            seen.add(href);

            const img = a.querySelector('img');
            const cover = img ? (img.src || img.getAttribute('data-src') || '') : '';
            const alt = img ? (img.alt || '') : '';
            const parent = a.closest('[data-e2e="user-post-item"]') || a.parentElement;
            const viewMatch = parent ? parent.innerText.match(/([0-9.]+[KMBkmb]?)/) : null;
            const viewText = viewMatch ? viewMatch[1] : '0';

            const videoId = href.split('/video/')[1] || '';

            videoItems.push({
              videoId,
              videoUrl: href,
              cover,
              title: alt,
              description: alt,
              views: viewText,
              like: '0',
              saves: '0',
              share: '0',
              comments: '0',
              authorUniqueId: uname,
              authorNickname: user.nickname || uname,
              authorAvatar: user.avatarLarger || user.avatarMedium || user.avatarThumb || '',
              duration: 0,
              isAD: alt.toLowerCase().includes('#ad') || alt.toLowerCase().includes('#sponsored'),
              isProfilePreview: true
            });

            if (videoItems.length >= 24) break;
          }

          const unique = videoItems.map(v => v.videoUrl);

          return {
            nickname: user.nickname || uname,
            avatar: user.avatarLarger || user.avatarMedium || user.avatarThumb || '',
            signature: user.signature || '',
            verified: Boolean(user.verified),
            category: user.commerceUserInfo?.category || '',
            isSeller: Boolean(user.ttSeller || user.commerceUserInfo?.commerceUser),
            bioLink: user.bioLink?.link || '',
            followerCount: Number(statsV2.followerCount || stats.followerCount || 0),
            heartCount: Number(statsV2.heartCount || stats.heartCount || stats.heart || 0),
            videoCount: Number(statsV2.videoCount || stats.videoCount || 0),
            followingCount: Number(statsV2.followingCount || stats.followingCount || 0),
            videoUrls: unique,
            videoItems
          };
        }, cleanUser);

        await page.close();

        const finalUrls = (profileData.videoUrls && profileData.videoUrls.length > 0)
          ? profileData.videoUrls
          : sampleVideos;

        return {
          username: cleanUser,
          profileUrl,
          nickname: profileData.nickname,
          avatar: profileData.avatar,
          signature: profileData.signature,
          verified: profileData.verified,
          category: profileData.category,
          isSeller: profileData.isSeller,
          bioLink: profileData.bioLink,
          followerCount: profileData.followerCount,
          heartCount: profileData.heartCount,
          videoCount: profileData.videoCount,
          followingCount: profileData.followingCount,
          videoUrls: finalUrls,
          videoItems: profileData.videoItems || [],
          sampleVideos,
          hasSampleVideos: sampleVideos.length > 0,
          isRestrictedList: finalUrls.length === 0
        };
      } finally {
        if (browser) {
          try { await browser.disconnect(); } catch (e) {}
        }
      }
    }, { username: cleanUser, job: 'creator-profile' });
  } catch (err) {
    console.error('All pool attempts failed for profile:', cleanUser, err.message);
    return {
      username: cleanUser,
      profileUrl,
      error: err.message,
      videoUrls: sampleVideos,
      sampleVideos,
      hasSampleVideos: sampleVideos.length > 0,
      isRestrictedList: true
    };
  }
}

function formatSupabaseQuota(userRecord) {
  const used = userRecord.quota_used || 0;
  const max = userRecord.quota_max ?? 50;
  const isUnlimited = Boolean(userRecord.is_unlimited);
  const isBlocked = Boolean(userRecord.is_blocked);
  const remaining = isUnlimited ? 999999 : Math.max(0, max - used);
  const isExceeded = !isUnlimited && used >= max;

  return {
    email: userRecord.email,
    name: userRecord.name || '',
    picture: userRecord.picture || '',
    used,
    max,
    remaining,
    isUnlimited,
    isBlocked,
    isExceeded
  };
}

async function resolveUserContext(req) {
  const sessionUser = auth.extractSessionFromRequest(req);
  if (sessionUser && sessionUser.email) {
    if (db.isConfigured()) {
      try {
        let userRecord = await db.getUser(sessionUser.email);
        if (!userRecord) {
          userRecord = await db.upsertUserOnLogin(sessionUser);
        }
        return {
          mode: 'supabase',
          authenticated: true,
          loginRequired: false,
          user: userRecord,
          quota: formatSupabaseQuota(userRecord)
        };
      } catch (dbErr) {
        console.warn('[Auth] Supabase lookup failed during session resolve:', dbErr.message);
      }
    }

    const key = `google:${sessionUser.email}`;
    const usage = limiter.getUsage(key);
    return {
      mode: 'local_google',
      authenticated: true,
      loginRequired: false,
      fp: key,
      user: sessionUser,
      quota: {
        ...usage,
        email: sessionUser.email,
        name: sessionUser.name || '',
        picture: sessionUser.picture || '',
        isUnlimited: false,
        isBlocked: false
      }
    };
  }

  if (auth.isLoginRequired()) {
    return {
      mode: 'unauthenticated',
      authenticated: false,
      loginRequired: true,
      user: null,
      quota: null
    };
  }

  const fp = getClientFingerprint(req);
  const clientIp = getClientIpForAdminLock(req);
  const guestKey = `guest:${fp.toLowerCase()}`;

  if (db.isConfigured()) {
    try {
      const guestRecord = await db.getUser(guestKey);
      if (guestRecord) {
        return {
          mode: 'supabase_guest',
          authenticated: false,
          loginRequired: false,
          fp,
          guestKey,
          clientIp,
          user: guestRecord,
          quota: formatSupabaseQuota(guestRecord)
        };
      }
      const localUsage = limiter.getUsage(fp);
      return {
        mode: 'supabase_guest',
        authenticated: false,
        loginRequired: false,
        fp,
        guestKey,
        clientIp,
        user: null,
        quota: {
          ...localUsage,
          email: guestKey,
          name: `Anonymous (${fp.slice(0, 12)})`,
          isUnlimited: false,
          isBlocked: false
        }
      };
    } catch (dbErr) {
      console.warn('[Quota] Supabase guest lookup failed, falling back to local limiter:', dbErr.message);
    }
  }

  const usage = limiter.getUsage(fp);
  return {
    mode: 'fingerprint',
    authenticated: false,
    loginRequired: false,
    fp,
    clientIp,
    user: null,
    quota: {
      ...usage,
      isUnlimited: false,
      isBlocked: false
    }
  };
}

function checkContextQuotaAllowed(ctx, requestedCount = 1) {
  if (!ctx.quota) return { allowed: false, reason: 'AUTH_REQUIRED' };
  if (ctx.quota.isBlocked) {
    return { allowed: false, reason: 'USER_BLOCKED', quota: ctx.quota };
  }
  if (ctx.quota.isUnlimited) {
    return { allowed: true, quota: ctx.quota };
  }
  const { used, max, remaining } = ctx.quota;
  if (used >= max) {
    return { allowed: false, reason: 'QUOTA_EXCEEDED', remaining: 0, quota: ctx.quota };
  }
  if (used + requestedCount > max) {
    return { allowed: false, reason: 'PARTIAL_EXCEEDED', remaining, quota: ctx.quota };
  }
  return { allowed: true, remaining: max - (used + requestedCount), quota: ctx.quota };
}

async function consumeContextQuota(ctx, count = 1) {
  if (ctx.mode === 'supabase' && ctx.user?.email) {
    const updated = await db.incrementUserQuota(ctx.user.email, count);
    return updated ? formatSupabaseQuota(updated) : ctx.quota;
  }
  if (ctx.mode === 'supabase_guest' && ctx.fp) {
    try {
      const updated = await db.incrementGuestQuota(ctx.fp, count, { ip: ctx.clientIp });
      limiter.consume(ctx.fp, count);
      return updated ? formatSupabaseQuota(updated) : ctx.quota;
    } catch (dbErr) {
      console.warn('[Quota] Failed saving guest usage to Supabase:', dbErr.message);
    }
  }
  if (ctx.fp) {
    const usage = limiter.consume(ctx.fp, count);
    return {
      ...usage,
      email: ctx.user?.email,
      name: ctx.user?.name,
      picture: ctx.user?.picture,
      isUnlimited: false,
      isBlocked: false
    };
  }
  return ctx.quota;
}

// In-memory brute-force protection for admin authentication
const ADMIN_MAX_FAILED_ATTEMPTS = 5;
const ADMIN_LOCKOUT_MS = 15 * 60 * 1000;
const adminAuthAttempts = new Map();

function getClientIpForAdminLock(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp) return String(cfIp).trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const firstIp = String(forwarded).split(',')[0].trim();
    if (firstIp) return firstIp;
  }
  return req.socket?.remoteAddress || 'unknown';
}

function extractTrafficMeta(req) {
  const ua = String(req.headers['user-agent'] || '');
  const isBot = /(bot|crawler|spider|uptimerobot|pingdom|cron-job|curl|wget|headless)/i.test(ua);
  const isMobile = /(mobi|android|iphone|ipad|ipod)/i.test(ua);
  const country = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
  const referrer = String(req.headers['referer'] || req.headers['referrer'] || '').trim();
  return {
    ip: getClientIpForAdminLock(req),
    country: (country && country !== 'XX') ? country : '',
    device: isMobile ? 'Mobile' : 'Desktop',
    referrer,
    isBot
  };
}

function timingSafeMatch(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Vercel serverless function & local Node.js handler
module.exports = async (req, res) => {
  const rawUrl = req.url || '/api';
  const parsed = new URL(rawUrl, 'http://localhost');
  const isAdminApi = parsed.pathname.startsWith('/api/admin');

  // Enable CORS on public API routes only; never expose wildcard CORS on admin API
  if (!isAdminApi) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, X-Sorot-Fingerprint, x-admin-code');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Ensure Browserless tokens from Supabase (if configured) are loaded
  await pool.ensureDbSync();

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }

  // --- Public Traffic Page-View Beacon (/api/track) ---
  if (parsed.pathname === '/api/track' && req.method === 'POST') {
    const meta = extractTrafficMeta(req);
    if (!meta.isBot) {
      const sessionUser = auth.extractSessionFromRequest(req);
      const fp = getClientFingerprint(req);
      const actor = sessionUser?.email || `guest:${fp}`;
      const allowedEvent = body?.event_type === 'page_view' ? 'page_view' : 'page_view';
      db.logTraffic({
        event_type: allowedEvent,
        actor,
        path: String(body?.path || '/').slice(0, 120),
        ip: meta.ip,
        country: meta.country,
        device: meta.device,
        referrer: String(body?.referrer || meta.referrer || '').slice(0, 300),
        items_count: 1,
        status: 'ok'
      }).catch(() => {});
    }
    return res.status(200).json({ ok: true });
  }

  // --- Public Auth Endpoints (/api/auth/*) ---
  if (parsed.pathname === '/api/auth/config' && req.method === 'GET') {
    const ctx = await resolveUserContext(req).catch(() => ({ authenticated: false, user: null, quota: null }));
    const contactSettings = await db.getContactSettings().catch(() => null);
    return res.status(200).json({
      ok: true,
      googleEnabled: auth.isGoogleAuthEnabled(),
      googleClientId: auth.getGoogleClientId() || null,
      emailAuthEnabled: true,
      loginRequired: auth.isLoginRequired(),
      supabaseEnabled: db.isConfigured(),
      authenticated: Boolean(ctx.authenticated),
      user: ctx.quota || ctx.user || null,
      contactSettings
    });
  }

  if (parsed.pathname === '/api/auth/register' && req.method === 'POST') {
    try {
      if (!db.isConfigured()) {
        return res.status(503).json({
          ok: false,
          error: 'Database Supabase belum terhubung di environment server.'
        });
      }

      const email = String(body?.email || '').trim().toLowerCase();
      const name = String(body?.name || '').trim();
      const password = String(body?.password || '');

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ ok: false, error: 'Masukkan alamat email yang valid.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ ok: false, error: 'Password minimal 6 karakter.' });
      }

      const passwordHash = auth.hashPassword(password);
      const dbUser = await db.registerEmailUser({ email, name, passwordHash });
      const userQuota = formatSupabaseQuota(dbUser);
      const sessionToken = auth.signSessionToken({
        email: dbUser.email,
        name: dbUser.name,
        picture: dbUser.picture || '',
        sub: dbUser.google_sub || ''
      });
      auth.setSessionCookie(res, req, sessionToken);
      const meta = extractTrafficMeta(req);
      db.logTraffic({
        event_type: 'auth_register',
        actor: dbUser.email,
        path: '/register',
        ip: meta.ip,
        country: meta.country,
        device: meta.device,
        items_count: 1,
        status: 'ok'
      }).catch(() => {});

      return res.status(200).json({
        ok: true,
        token: sessionToken,
        user: userQuota
      });
    } catch (err) {
      const status = err.code === 'EMAIL_EXISTS' ? 409 : 400;
      return res.status(status).json({
        ok: false,
        error: err.message || 'Pendaftaran gagal'
      });
    }
  }

  if (parsed.pathname === '/api/auth/login' && req.method === 'POST') {
    try {
      if (!db.isConfigured()) {
        return res.status(503).json({
          ok: false,
          error: 'Database Supabase belum terhubung di environment server.'
        });
      }

      const email = String(body?.email || '').trim().toLowerCase();
      const password = String(body?.password || '');
      if (!email || !password) {
        return res.status(400).json({ ok: false, error: 'Email dan password wajib diisi.' });
      }

      const dbUser = await db.getUser(email);
      if (!dbUser) {
        return res.status(401).json({ ok: false, error: 'Email belum terdaftar. Silakan daftar terlebih dahulu.' });
      }
      if (!dbUser.password_hash) {
        return res.status(401).json({ ok: false, error: 'Akun ini terdaftar via Google. Silakan masuk menggunakan tombol Google.' });
      }
      if (!auth.verifyPassword(password, dbUser.password_hash)) {
        return res.status(401).json({ ok: false, error: 'Email atau password salah.' });
      }

      await db.touchUserLastSeen(email);
      const userQuota = formatSupabaseQuota(dbUser);
      const sessionToken = auth.signSessionToken({
        email: dbUser.email,
        name: dbUser.name,
        picture: dbUser.picture || '',
        sub: dbUser.google_sub || ''
      });
      auth.setSessionCookie(res, req, sessionToken);
      const meta = extractTrafficMeta(req);
      db.logTraffic({
        event_type: 'auth_login',
        actor: dbUser.email,
        path: '/login',
        ip: meta.ip,
        country: meta.country,
        device: meta.device,
        items_count: 1,
        status: 'ok'
      }).catch(() => {});

      return res.status(200).json({
        ok: true,
        token: sessionToken,
        user: userQuota
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err.message || 'Login gagal'
      });
    }
  }

  if (parsed.pathname === '/api/auth/google' && req.method === 'POST') {
    try {
      const credential = body?.credential || body?.idToken;
      const googleProfile = await auth.verifyGoogleIdToken(credential);

      let userQuota = null;
      if (db.isConfigured()) {
        try {
          const dbUser = await db.upsertUserOnLogin({
            email: googleProfile.email,
            name: googleProfile.name,
            picture: googleProfile.picture,
            google_sub: googleProfile.sub
          });
          userQuota = formatSupabaseQuota(dbUser);
          if (!userQuota.email) userQuota.email = googleProfile.email;
        } catch (dbErr) {
          console.error('[Auth] Supabase upsert failed on Google login:', dbErr.message);
          return res.status(500).json({
            ok: false,
            error: `Gagal menyimpan akun ke Supabase: ${dbErr.message}. Pastikan SUPABASE_SERVICE_ROLE_KEY (bukan anon key) dan schema.sql sudah terpasang.`
          });
        }
      } else {
        const usage = limiter.getUsage(`google:${googleProfile.email}`);
        userQuota = {
          ...usage,
          email: googleProfile.email,
          name: googleProfile.name,
          picture: googleProfile.picture,
          isUnlimited: false,
          isBlocked: false
        };
      }

      const sessionToken = auth.signSessionToken(googleProfile);
      auth.setSessionCookie(res, req, sessionToken);
      const meta = extractTrafficMeta(req);
      db.logTraffic({
        event_type: 'auth_login',
        actor: googleProfile.email,
        path: '/google-login',
        ip: meta.ip,
        country: meta.country,
        device: meta.device,
        items_count: 1,
        status: 'ok'
      }).catch(() => {});

      return res.status(200).json({
        ok: true,
        token: sessionToken,
        user: userQuota
      });
    } catch (err) {
      return res.status(401).json({
        ok: false,
        error: err.message || 'Gagal memverifikasi login Google'
      });
    }
  }

  if (parsed.pathname === '/api/auth/logout' && req.method === 'POST') {
    auth.clearSessionCookie(res, req);
    return res.status(200).json({ ok: true });
  }

  if (parsed.pathname === '/api/auth/me' && req.method === 'GET') {
    try {
      const ctx = await resolveUserContext(req);
      if (!ctx.authenticated) {
        return res.status(200).json({ ok: true, authenticated: false, user: null });
      }
      return res.status(200).json({ ok: true, authenticated: true, user: ctx.quota || ctx.user });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  // Helper to verify admin passcode (constant-time comparison + brute-force lockout)
  const checkAdminAuth = (explicitCode = null) => {
    const adminCode = (process.env.ADMIN_SECRET_CODE || 'sorotganteng').trim();
    const provided = (
      explicitCode !== null
        ? explicitCode
        : (req.headers['x-admin-code'] || req.headers['authorization']?.replace(/^Bearer\s+/i, '') || '')
    ).trim();
    return Boolean(provided && timingSafeMatch(provided, adminCode));
  };

  // --- Admin GUI Endpoints (/api/admin/*) ---
  if (parsed.pathname.startsWith('/api/admin')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const clientIp = getClientIpForAdminLock(req);
    const nowMs = Date.now();
    const attemptState = adminAuthAttempts.get(clientIp);
    if (attemptState && attemptState.lockedUntil && nowMs < attemptState.lockedUntil) {
      const waitMin = Math.ceil((attemptState.lockedUntil - nowMs) / 60000);
      return res.status(429).json({
        ok: false,
        error: `Terlalu banyak percobaan gagal. Akses dikunci sementara (${waitMin} menit lagi).`
      });
    }

    const recordAdminFailure = () => {
      const prev = adminAuthAttempts.get(clientIp) || { count: 0, lockedUntil: 0 };
      const nextCount = (prev.lockedUntil && nowMs >= prev.lockedUntil) ? 1 : prev.count + 1;
      const lockedUntil = nextCount >= ADMIN_MAX_FAILED_ATTEMPTS ? nowMs + ADMIN_LOCKOUT_MS : 0;
      adminAuthAttempts.set(clientIp, { count: nextCount, lockedUntil });
      return { nextCount, lockedUntil };
    };

    // 1. Verify Passcode
    if (parsed.pathname === '/api/admin/verify' && req.method === 'POST') {
      const codeInput = (body?.code || '').trim();
      if (checkAdminAuth(codeInput)) {
        adminAuthAttempts.delete(clientIp);
        return res.status(200).json({
          ok: true,
          message: 'Akses admin berhasil diverifikasi',
          supabaseConnected: db.isConfigured(),
          googleAuthEnabled: auth.isGoogleAuthEnabled(),
          ...pool.getStatus(true)
        });
      }
      const { nextCount, lockedUntil } = recordAdminFailure();
      return res.status(lockedUntil ? 429 : 401).json({
        ok: false,
        error: lockedUntil
          ? 'Terlalu banyak percobaan salah. Akses dikunci selama 15 menit.'
          : `Code masuk salah (${nextCount}/${ADMIN_MAX_FAILED_ATTEMPTS}). Akses ditolak.`
      });
    }

    // Authentication Gate for all subsequent admin actions
    if (!checkAdminAuth()) {
      recordAdminFailure();
      return res.status(401).json({ error: 'Unauthorized: Invalid admin code' });
    }
    adminAuthAttempts.delete(clientIp);

    // 2. Get full pool details
    if (parsed.pathname === '/api/admin/tokens' && req.method === 'GET') {
      return res.status(200).json({
        ok: true,
        supabaseConnected: db.isConfigured(),
        googleAuthEnabled: auth.isGoogleAuthEnabled(),
        ...pool.getStatus(true)
      });
    }

    // 3. Add new token(s) with optional custom name
    if (parsed.pathname === '/api/admin/tokens' && req.method === 'POST') {
      let tokenList = [];
      if (body?.token && body?.name) {
        tokenList = [{ name: body.name.trim(), token: body.token.trim() }];
      } else if (body?.tokens) {
        const rawTokens = Array.isArray(body.tokens) ? body.tokens : String(body.tokens).split(/[\r\n,]+/);
        tokenList = rawTokens.map(t => (t || '').trim()).filter(Boolean);
      } else if (body?.token) {
        tokenList = [body.token.trim()];
      }

      const result = pool.addTokens(tokenList);
      return res.status(200).json({
        ok: true,
        message: `${result.added.length} token berhasil ditambahkan dan disimpan ke pool`,
        added: result.added,
        ...pool.getStatus(true)
      });
    }

    // 4. Update custom account name/alias or quota telemetry
    if (parsed.pathname === '/api/admin/tokens' && req.method === 'PATCH') {
      const target = body?.id || body?.token;
      const newName = body?.name;
      const hasQuotaUpdate = body?.unitsUsed !== undefined || body?.unitsLimit !== undefined || body?.resetExhausted !== undefined;
      if (!target || (!newName && !hasQuotaUpdate)) {
        return res.status(400).json({ error: 'Target node ID/token serta nama atau pembaruan kuota wajib diisi' });
      }
      try {
        if (newName) {
          pool.updateTokenName(target, newName);
        }
        if (hasQuotaUpdate) {
          pool.updateTokenQuota(target, {
            unitsUsed: body?.unitsUsed,
            unitsLimit: body?.unitsLimit,
            resetExhausted: body?.resetExhausted
          });
        }
        return res.status(200).json({
          ok: true,
          message: `Pengaturan node ${target} berhasil diperbarui`,
          ...pool.getStatus(true)
        });
      } catch (err) {
        return res.status(404).json({ error: err.message });
      }
    }

    // 5. Delete token
    if (parsed.pathname === '/api/admin/tokens' && req.method === 'DELETE') {
      const target = body?.id || body?.token;
      if (!target) {
        return res.status(400).json({ error: 'Missing target token id or token string' });
      }
      try {
        const result = pool.removeToken(target);
        return res.status(200).json({
          ok: true,
          message: `Token ${target} berhasil dihapus dari pool`,
          ...pool.getStatus(true)
        });
      } catch (err) {
        return res.status(404).json({ error: err.message });
      }
    }

    // 5. Test connection of a token
    if (parsed.pathname === '/api/admin/test-token' && req.method === 'POST') {
      const tokenToTest = body?.token;
      if (!tokenToTest) {
        return res.status(400).json({ error: 'Missing token to test' });
      }
      const testResult = await pool.testConnection(tokenToTest);
      return res.status(200).json(testResult);
    }

    // 6. View Quotas list (local fingerprints)
    if (parsed.pathname === '/api/admin/quotas' && req.method === 'GET') {
      return res.status(200).json({ ok: true, quotas: limiter.getAllStats() });
    }

    // 7. Reset Quotas (local fingerprints)
    if (parsed.pathname === '/api/admin/quotas/reset' && req.method === 'POST') {
      const targetFp = body?.fingerprint;
      if (targetFp) {
        limiter.reset(targetFp);
        return res.status(200).json({ ok: true, message: `Quota untuk ${targetFp} direset`, quotas: limiter.getAllStats() });
      } else {
        limiter.resetAll();
        return res.status(200).json({ ok: true, message: 'Semua quota berhasil direset ke 0', quotas: limiter.getAllStats() });
      }
    }

    // 8. Manage All Users (Google, Email, and Anonymous Guests) via Supabase (/api/admin/users)
    if (parsed.pathname === '/api/admin/users' && req.method === 'GET') {
      if (!db.isConfigured()) {
        const localGuests = limiter.getAllStats().map(g => ({
          email: `guest:${g.fingerprint}`,
          name: `Anonymous (${String(g.fingerprint || '').slice(0, 14)})`,
          auth_provider: 'guest',
          quota_used: g.used || 0,
          quota_max: 50,
          is_unlimited: false,
          is_blocked: false,
          notes: 'Lokal (belum terhubung Supabase)',
          first_seen: g.firstSeen,
          last_seen: g.lastSeen
        }));
        return res.status(200).json({ ok: true, supabaseConnected: false, users: localGuests });
      }
      try {
        const dbUsers = await db.listUsers();
        const existingKeys = new Set(dbUsers.map(u => String(u.email || '').toLowerCase()));
        const localOnlyGuests = limiter.getAllStats()
          .filter(g => !existingKeys.has(`guest:${String(g.fingerprint || '').toLowerCase()}`))
          .map(g => ({
            email: `guest:${g.fingerprint}`,
            name: `Anonymous (${String(g.fingerprint || '').slice(0, 14)})`,
            auth_provider: 'guest',
            quota_used: g.used || 0,
            quota_max: 50,
            is_unlimited: false,
            is_blocked: false,
            notes: 'Lokal sesi saat ini',
            first_seen: g.firstSeen,
            last_seen: g.lastSeen
          }));
        const allUsers = [...dbUsers, ...localOnlyGuests];
        return res.status(200).json({ ok: true, supabaseConnected: true, users: allUsers });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    if (parsed.pathname === '/api/admin/users' && (req.method === 'POST' || req.method === 'PATCH')) {
      if (!db.isConfigured()) {
        return res.status(400).json({ ok: false, error: 'Supabase belum dikonfigurasi di environment server.' });
      }
      try {
        const email = (body?.email || '').trim().toLowerCase();
        if (!email || (!email.includes('@') && !email.startsWith('guest:'))) {
          return res.status(400).json({ ok: false, error: 'Email atau ID guest tidak valid' });
        }
        const user = await db.adminUpsertUser({
          email,
          name: body?.name,
          quota_max: body?.quota_max,
          is_unlimited: body?.is_unlimited,
          is_blocked: body?.is_blocked,
          quota_used: body?.quota_used,
          notes: body?.notes
        });
        const users = await db.listUsers();
        return res.status(200).json({
          ok: true,
          message: `Pengaturan untuk ${email} berhasil diperbarui`,
          user,
          users
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    if (parsed.pathname === '/api/admin/users' && req.method === 'DELETE') {
      try {
        const email = (body?.email || '').trim().toLowerCase();
        if (!email) return res.status(400).json({ ok: false, error: 'Email atau ID guest wajib diisi' });
        if (email.startsWith('guest:')) {
          limiter.reset(email.slice(6));
        }
        if (db.isConfigured()) {
          await db.deleteUser(email);
          const users = await db.listUsers();
          return res.status(200).json({ ok: true, message: `User ${email} dihapus`, users });
        }
        return res.status(200).json({ ok: true, message: `User ${email} dihapus`, users: [] });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    if (parsed.pathname === '/api/admin/users/reset' && req.method === 'POST') {
      try {
        const email = (body?.email || '').trim().toLowerCase();
        if (email) {
          if (email.startsWith('guest:')) limiter.reset(email.slice(6));
          if (db.isConfigured()) await db.resetUserQuota(email);
        } else {
          limiter.resetAll();
          if (db.isConfigured()) await db.resetAllUserQuotas();
        }
        const users = db.isConfigured() ? await db.listUsers() : [];
        return res.status(200).json({
          ok: true,
          message: email ? `Kuota untuk ${email} direset ke 0` : 'Semua kuota user direset ke 0',
          users
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    // 9. Traffic & Usage Analytics (/api/admin/traffic)
    if (parsed.pathname === '/api/admin/traffic' && req.method === 'GET') {
      try {
        const days = parseInt(parsed.searchParams.get('days') || '7', 10) || 7;
        const analytics = await db.getTrafficAnalytics(days);
        return res.status(200).json({ ok: true, ...analytics });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    // 10. Contact / Upgrade Settings (/api/admin/settings/contact)
    if (parsed.pathname === '/api/admin/settings/contact' && req.method === 'GET') {
      try {
        const settings = await db.getContactSettings();
        return res.status(200).json({ ok: true, settings });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    if (parsed.pathname === '/api/admin/settings/contact' && (req.method === 'POST' || req.method === 'PATCH')) {
      try {
        const settings = await db.saveContactSettings(body || {});
        return res.status(200).json({
          ok: true,
          message: 'Pengaturan kontak penambahan kuota berhasil disimpan',
          settings
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    return res.status(404).json({ error: 'Admin route not found' });
  }

  // Quota status inspection endpoint (/api/quota)
  if (req.method === 'GET' && (parsed.pathname === '/api/quota' || parsed.searchParams.has('quota'))) {
    try {
      const ctx = await resolveUserContext(req);
      return res.status(200).json({
        ok: true,
        authenticated: ctx.authenticated,
        loginRequired: ctx.loginRequired,
        ...(ctx.quota || { used: 0, max: 50, remaining: 50, isUnlimited: false, isBlocked: false, isExceeded: false })
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  // Diagnostic, Health & Supabase Keepalive endpoint
  if (req.method === 'GET') {
    const isReload = parsed.pathname.includes('/reload') || parsed.searchParams.has('reload');

    if (isReload) {
      if (process.env.NODE_ENV !== 'production') {
        require('dotenv').config({ override: true });
      }
      pool.loadTokens();
      pool._dbSynced = false;
      await pool.ensureDbSync();
    }

    const dbStatus = await db.ping();

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Sorot-Engine', 'sorot-engine');
    return res.status(200).json({
      status: 'healthy',
      engine: 'sorot-engine',
      reloaded: isReload,
      supabase: dbStatus
    });
  }

  console.log('API request received:', req.method, req.url);

  try {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: "Method not allowed" });
    }

    res.setHeader('X-Sorot-Engine', 'sorot-engine');

    const ctx = await resolveUserContext(req);
    if (ctx.loginRequired && !ctx.authenticated) {
      return res.status(401).json({
        error: "AUTH_REQUIRED",
        title: "Login dengan Google Diperlukan",
        message: "Silakan login menggunakan akun Google terlebih dahulu untuk menjalankan analitik video TikTok."
      });
    }

    const quotaUsage = ctx.quota;
    if (quotaUsage?.isBlocked) {
      return res.status(403).json({
        error: "USER_BLOCKED",
        title: "Akses Akun Dibatasi",
        message: "Akun Anda sedang dibatasi oleh administrator. Silakan hubungi tim Secommercs untuk mengaktifkan kembali akses.",
        quota: quotaUsage
      });
    }

    res.setHeader('X-Sorot-Quota-Used', quotaUsage.used);
    res.setHeader('X-Sorot-Quota-Remaining', quotaUsage.isUnlimited ? 'unlimited' : quotaUsage.remaining);
    res.setHeader('X-Sorot-Quota-Max', quotaUsage.isUnlimited ? 'unlimited' : quotaUsage.max);

    const actorLabel = ctx.user?.email || (ctx.fp ? `guest:${ctx.fp}` : 'anonymous');
    const trafficMeta = extractTrafficMeta(req);
    const reqStartMs = Date.now();

    // Handle profile extraction mode
    if (body?.username) {
      if (quotaUsage.isExceeded) {
        db.logTraffic({
          event_type: 'scrape_profile',
          actor: actorLabel,
          path: `/@${String(body.username).replace(/@+/g, '')}`,
          ip: trafficMeta.ip,
          country: trafficMeta.country,
          device: trafficMeta.device,
          items_count: 0,
          status: 'quota_exceeded'
        }).catch(() => {});
        return res.status(429).json({
          error: "QUOTA_EXCEEDED",
          title: "You're an Amazing Runner, Slow Down or Contact Us",
          message: `You have completed your ${quotaUsage.max}-video analysis limit. Your creative pace is remarkable! To protect server resources and maintain zero-latency intelligence, please pause or contact our team for unlimited access.`,
          quota: quotaUsage
        });
      }

      console.log(`Profile extraction requested for: ${body.username} [User: ${actorLabel}]`);
      const profileResult = await getTikTokUserVideos(body.username);
      if (profileResult && typeof profileResult === 'object') {
        delete profileResult._poolMeta;
      }
      db.logTraffic({
        event_type: 'scrape_profile',
        actor: actorLabel,
        path: `/@${String(body.username).replace(/@+/g, '')}`,
        ip: trafficMeta.ip,
        country: trafficMeta.country,
        device: trafficMeta.device,
        items_count: Array.isArray(profileResult?.videoItems) ? profileResult.videoItems.length : 0,
        status: profileResult?.error ? 'error' : 'ok',
        duration_ms: Date.now() - reqStartMs
      }).catch(() => {});
      return res.status(200).json(profileResult);
    }

    // Handle URL array mode
    const urls = body?.urls;
    if (!urls || !Array.isArray(urls)) {
      return res.status(400).json({ error: "Invalid request, missing urls or username" });
    }

    const cleanedUrls = urls.map(normalizeTikTokUrl).filter(u => u.length > 0);
    if (cleanedUrls.length === 0) {
      return res.status(400).json({ error: "URL tidak valid. Hanya link TikTok resmi (tiktok.com / vm.tiktok.com) yang diizinkan." });
    }
    const quotaCheck = checkContextQuotaAllowed(ctx, cleanedUrls.length);

    if (!quotaCheck.allowed) {
      db.logTraffic({
        event_type: 'scrape_urls',
        actor: actorLabel,
        path: '/api',
        ip: trafficMeta.ip,
        country: trafficMeta.country,
        device: trafficMeta.device,
        items_count: cleanedUrls.length,
        status: quotaCheck.reason === 'USER_BLOCKED' ? 'blocked' : 'quota_exceeded'
      }).catch(() => {});

      if (quotaCheck.reason === 'USER_BLOCKED') {
        return res.status(403).json({
          error: "USER_BLOCKED",
          title: "Akses Akun Dibatasi",
          message: "Akun Anda sedang dibatasi oleh administrator. Silakan hubungi tim Secommercs.",
          quota: quotaUsage
        });
      }

      const isCapped = quotaUsage.used >= quotaUsage.max;
      return res.status(429).json({
        error: "QUOTA_EXCEEDED",
        title: "You're an Amazing Runner, Slow Down or Contact Us",
        message: isCapped
          ? `You have analyzed ${quotaUsage.used} out of ${quotaUsage.max} links! Your momentum is extraordinary. Please slow down and let these insights settle, or contact our team to unlock unlimited enterprise pipelines.`
          : `You have ${quotaCheck.remaining} link slot(s) remaining in your quota of ${quotaUsage.max}, but submitted a batch of ${cleanedUrls.length} links. Please submit ${quotaCheck.remaining} or fewer links, or contact our team to unlock unlimited runs.`,
        quota: quotaUsage
      });
    }

    console.log(`Processing ${cleanedUrls.length} URL(s) across Browserless pool for [${actorLabel}]:`, cleanedUrls);

    // Concurrently process across pool with round-robin distribution
    const results = await Promise.all(cleanedUrls.map(getTikTokData));
    console.log('Results processed successfully via Browserless pool');

    // Increment links consumed
    const updatedQuota = await consumeContextQuota(ctx, cleanedUrls.length);
    res.setHeader('X-Sorot-Quota-Used', updatedQuota.used);
    res.setHeader('X-Sorot-Quota-Remaining', updatedQuota.isUnlimited ? 'unlimited' : updatedQuota.remaining);
    console.log(`[Limiter] Actor ${actorLabel} consumed ${cleanedUrls.length} links. Total: ${updatedQuota.used}/${updatedQuota.isUnlimited ? 'UNLIMITED' : updatedQuota.max}`);

    db.logTraffic({
      event_type: 'scrape_urls',
      actor: actorLabel,
      path: '/api',
      ip: trafficMeta.ip,
      country: trafficMeta.country,
      device: trafficMeta.device,
      items_count: cleanedUrls.length,
      status: 'ok',
      duration_ms: Date.now() - reqStartMs
    }).catch(() => {});

    // Sanitize results: strip internal node and worker credentials before sending to client
    const sanitizedResults = results.map(item => {
      if (item && typeof item === 'object') {
        const { _poolMeta, ...rest } = item;
        return rest;
      }
      return item;
    });

    return res.status(200).json(sanitizedResults);
  } catch (error) {
    console.error('Unhandled API error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
};
