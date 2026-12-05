/**
 * Lightweight Supabase PostgREST client using built-in Node 18+ fetch.
 * Keeps Render Free Tier builds fast with zero extra npm dependencies.
 */

const DEFAULT_CONTACT_SETTINGS = {
  type: 'whatsapp', // 'whatsapp' | 'url'
  whatsappNumber: '',
  customUrl: '',
  buttonLabel: 'Contact Us (WhatsApp / Team)',
  messageTemplate: 'Halo Secommercs, saya sudah mencapai limit {{max}} video di Sorot{{email}} dan ingin upgrade akses unlimited.'
};

function normalizeWhatsappNumber(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  }
  return digits.slice(0, 20);
}

class SupabaseDB {
  constructor() {
    this.recentTrafficBuffer = [];
    this.trafficTableAvailable = true;
    this.contactSettingsCache = { ...DEFAULT_CONTACT_SETTINGS };
  }

  getConfig() {
    const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const key = (
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      ''
    ).trim();
    return { url, key };
  }

  isConfigured() {
    const { url, key } = this.getConfig();
    return Boolean(url && key);
  }

  async request(tablePath, options = {}) {
    const { url, key } = this.getConfig();
    if (!url || !key) {
      throw new Error('Supabase credentials are not configured');
    }

    const headers = {
      apikey: key,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    if (!key.startsWith('sb_')) {
      headers.Authorization = `Bearer ${key}`;
    }

    const res = await fetch(`${url}/rest/v1/${tablePath}`, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    });

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = text;
    }

    if (!res.ok) {
      const msg = (data && (data.message || data.error || data.hint)) || `Supabase HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.details = data;
      throw err;
    }

    return data;
  }

  async ping() {
    if (!this.isConfigured()) return { configured: false, ok: false };
    try {
      await this.request('sorot_users?select=email&limit=1', { method: 'GET' });
      return { configured: true, ok: true };
    } catch (e) {
      return { configured: true, ok: false, error: e.message };
    }
  }

  async getUser(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !this.isConfigured()) return null;

    const rows = await this.request(
      `sorot_users?email=eq.${encodeURIComponent(cleanEmail)}&select=*&limit=1`
    );
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  }

  async upsertUserOnLogin({ email, name = '', picture = '', google_sub = '' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) throw new Error('Email wajib diisi');

    const existing = await this.getUser(cleanEmail);
    const nowIso = new Date().toISOString();

    if (existing) {
      const updated = await this.request(
        `sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: {
            name: name || existing.name || '',
            picture: picture || existing.picture || '',
            google_sub: google_sub || existing.google_sub || '',
            last_seen: nowIso
          }
        }
      );
      const row = Array.isArray(updated) && updated[0] ? updated[0] : existing;
      return {
        ...existing,
        ...(row && typeof row === 'object' ? row : {}),
        email: (row && row.email) || existing.email || cleanEmail
      };
    }

    const insertPayload = {
      email: cleanEmail,
      name: name || '',
      picture: picture || '',
      google_sub: google_sub || '',
      quota_used: 0,
      quota_max: 50,
      is_unlimited: false,
      is_blocked: false,
      notes: '',
      first_seen: nowIso,
      last_seen: nowIso
    };

    const created = await this.request('sorot_users', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: insertPayload
    });

    const row = Array.isArray(created) ? created[0] : created;
    return (row && row.email) ? row : insertPayload;
  }

  async registerEmailUser({ email, name = '', passwordHash }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new Error('Format email tidak valid');
    }

    const existing = await this.getUser(cleanEmail);
    const nowIso = new Date().toISOString();

    if (existing) {
      if (existing.password_hash) {
        const err = new Error('Email ini sudah terdaftar. Silakan gunakan tab Masuk.');
        err.code = 'EMAIL_EXISTS';
        throw err;
      }
      if (existing.google_sub) {
        const err = new Error('Email ini sudah terdaftar menggunakan Login Google. Silakan masuk dengan Google.');
        err.code = 'EMAIL_EXISTS';
        throw err;
      }
      // Pre-approved VIP/custom user created by admin before user signed up: attach password!
      try {
        const updated = await this.request(
          `sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`,
          {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: {
              name: name || existing.name || cleanEmail.split('@')[0],
              auth_provider: 'email',
              password_hash: passwordHash,
              last_seen: nowIso
            }
          }
        );
        return Array.isArray(updated) && updated[0] ? updated[0] : existing;
      } catch (e) {
        if (/password_hash|auth_provider/i.test(e.message)) {
          throw new Error('Skema tabel Supabase perlu diupdate. Jalankan ALTER TABLE di supabase/schema.sql pada SQL Editor Supabase.');
        }
        throw e;
      }
    }

    try {
      const created = await this.request('sorot_users', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: {
          email: cleanEmail,
          name: name || cleanEmail.split('@')[0],
          picture: '',
          google_sub: '',
          auth_provider: 'email',
          password_hash: passwordHash,
          quota_used: 0,
          quota_max: 50,
          is_unlimited: false,
          is_blocked: false,
          notes: '',
          first_seen: nowIso,
          last_seen: nowIso
        }
      });
      return Array.isArray(created) && created[0] ? created[0] : created;
    } catch (e) {
      if (/password_hash|auth_provider/i.test(e.message)) {
        throw new Error('Skema tabel Supabase perlu diupdate. Jalankan ALTER TABLE di supabase/schema.sql pada SQL Editor Supabase.');
      }
      throw e;
    }
  }

  async touchUserLastSeen(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !this.isConfigured()) return;
    await this.request(`sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`, {
      method: 'PATCH',
      body: { last_seen: new Date().toISOString() }
    }).catch(() => {});
  }

  async adminUpsertUser({ email, name, quota_max, is_unlimited, is_blocked, quota_used, notes }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || (!cleanEmail.includes('@') && !cleanEmail.startsWith('guest:'))) {
      throw new Error('Format email atau ID guest tidak valid');
    }

    const existing = await this.getUser(cleanEmail);
    const nowIso = new Date().toISOString();

    if (existing) {
      const patch = { last_seen: nowIso };
      if (name !== undefined) patch.name = String(name);
      if (quota_max !== undefined) patch.quota_max = Math.max(0, parseInt(quota_max, 10) || 0);
      if (is_unlimited !== undefined) patch.is_unlimited = Boolean(is_unlimited);
      if (is_blocked !== undefined) patch.is_blocked = Boolean(is_blocked);
      if (quota_used !== undefined) patch.quota_used = Math.max(0, parseInt(quota_used, 10) || 0);
      if (notes !== undefined) patch.notes = String(notes);

      const updated = await this.request(
        `sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: patch
        }
      );
      return Array.isArray(updated) && updated[0] ? updated[0] : existing;
    }

    const created = await this.request('sorot_users', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: {
        email: cleanEmail,
        name: name ? String(name) : cleanEmail.split('@')[0],
        picture: '',
        google_sub: '',
        quota_used: quota_used !== undefined ? Math.max(0, parseInt(quota_used, 10) || 0) : 0,
        quota_max: quota_max !== undefined ? Math.max(0, parseInt(quota_max, 10) || 50) : 50,
        is_unlimited: Boolean(is_unlimited),
        is_blocked: Boolean(is_blocked),
        notes: notes ? String(notes) : '',
        first_seen: nowIso,
        last_seen: nowIso
      }
    });

    return Array.isArray(created) && created[0] ? created[0] : created;
  }

  async incrementUserQuota(email, count = 1) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const user = await this.getUser(cleanEmail);
    if (!user) return null;

    const newUsed = (user.quota_used || 0) + Math.max(0, parseInt(count, 10) || 0);
    const updated = await this.request(
      `sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: {
          quota_used: newUsed,
          last_seen: new Date().toISOString()
        }
      }
    );

    return Array.isArray(updated) && updated[0] ? updated[0] : { ...user, quota_used: newUsed };
  }

  async incrementGuestQuota(fingerprint, count = 1, meta = {}) {
    const cleanFp = String(fingerprint || 'anonymous').trim().toLowerCase();
    const guestKey = cleanFp.startsWith('guest:') ? cleanFp : `guest:${cleanFp}`;
    const addCount = Math.max(0, parseInt(count, 10) || 0);
    const nowIso = new Date().toISOString();
    const ipNote = meta.ip ? `IP: ${meta.ip}` : '';

    const existing = await this.getUser(guestKey);
    if (existing) {
      const newUsed = (existing.quota_used || 0) + addCount;
      const patch = {
        quota_used: newUsed,
        last_seen: nowIso
      };
      if (ipNote && !String(existing.notes || '').includes(ipNote)) {
        patch.notes = existing.notes ? `${existing.notes} | ${ipNote}` : ipNote;
      }
      const updated = await this.request(
        `sorot_users?email=eq.${encodeURIComponent(guestKey)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: patch
        }
      );
      const row = Array.isArray(updated) && updated[0] ? updated[0] : { ...existing, ...patch };
      return { ...row, email: row.email || guestKey };
    }

    const shortLabel = cleanFp.replace(/^guest:/, '').slice(0, 14);
    const basePayload = {
      email: guestKey,
      name: `Anonymous (${shortLabel || 'visitor'})`,
      picture: '',
      google_sub: '',
      quota_used: addCount,
      quota_max: 50,
      is_unlimited: false,
      is_blocked: false,
      notes: ipNote,
      first_seen: nowIso,
      last_seen: nowIso
    };

    try {
      const created = await this.request('sorot_users', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: { ...basePayload, auth_provider: 'guest' }
      });
      const row = Array.isArray(created) && created[0] ? created[0] : basePayload;
      return { ...row, email: row.email || guestKey };
    } catch (e) {
      if (/auth_provider/i.test(e.message)) {
        const created = await this.request('sorot_users', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: basePayload
        });
        const row = Array.isArray(created) && created[0] ? created[0] : basePayload;
        return { ...row, email: row.email || guestKey };
      }
      throw e;
    }
  }

  async resetUserQuota(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return null;

    const updated = await this.request(
      `sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: { quota_used: 0 }
      }
    );
    return Array.isArray(updated) && updated[0] ? updated[0] : null;
  }

  async resetAllUserQuotas() {
    await this.request('sorot_users?quota_used=gt.0', {
      method: 'PATCH',
      body: { quota_used: 0 }
    });
    return { ok: true };
  }

  async listUsers() {
    if (!this.isConfigured()) return [];
    const rows = await this.request('sorot_users?select=*&order=last_seen.desc&limit=500');
    return Array.isArray(rows)
      ? rows.filter(r => !String(r.email || '').startsWith('__config__:'))
      : [];
  }

  async deleteUser(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return { ok: false };
    await this.request(`sorot_users?email=eq.${encodeURIComponent(cleanEmail)}`, {
      method: 'DELETE'
    });
    return { ok: true };
  }

  // --- Browserless Token Persistence ---
  async listTokens() {
    if (!this.isConfigured()) return [];
    const rows = await this.request('sorot_tokens?select=*&order=created_at.asc');
    return Array.isArray(rows) ? rows : [];
  }

  async syncTokens(items = []) {
    if (!this.isConfigured()) return;
    try {
      // Clear existing rows and replace with current active list
      await this.request('sorot_tokens?id=not.is.null', { method: 'DELETE' });
      if (items.length === 0) return;

      const richPayload = items.map((item, idx) => ({
        id: item.id || `node-${idx + 1}`,
        name: item.name || `Akun ${idx + 1}`,
        token: item.token,
        units_used: item.unitsUsed || 0,
        units_limit: item.unitsLimit || 1000,
        is_exhausted: Boolean(item.isExhausted),
        last_error: item.lastError || '',
        last_used_at: item.lastSuccessTime ? new Date(item.lastSuccessTime).toISOString() : null
      }));

      try {
        await this.request('sorot_tokens', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates' },
          body: richPayload
        });
      } catch (colErr) {
        if (/units_used|units_limit|is_exhausted|last_error|last_used_at/i.test(colErr.message)) {
          const basicPayload = items.map((item, idx) => ({
            id: item.id || `node-${idx + 1}`,
            name: item.name || `Akun ${idx + 1}`,
            token: item.token
          }));
          await this.request('sorot_tokens', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates' },
            body: basicPayload
          });
        } else {
          throw colErr;
        }
      }
    } catch (e) {
      console.warn('[SupabaseDB] Failed to sync tokens:', e.message);
    }
  }

  async updateTokenTelemetry(token, telemetry = {}) {
    if (!this.isConfigured() || !token) return;
    try {
      const patch = {};
      if (telemetry.unitsUsed !== undefined) patch.units_used = Math.max(0, parseInt(telemetry.unitsUsed, 10) || 0);
      if (telemetry.unitsLimit !== undefined) patch.units_limit = Math.max(0, parseInt(telemetry.unitsLimit, 10) || 0);
      if (telemetry.isExhausted !== undefined) patch.is_exhausted = Boolean(telemetry.isExhausted);
      if (telemetry.lastError !== undefined) patch.last_error = String(telemetry.lastError || '').slice(0, 500);
      if (telemetry.lastUsedAt !== undefined) patch.last_used_at = telemetry.lastUsedAt;
      if (Object.keys(patch).length === 0) return;

      await this.request(`sorot_tokens?token=eq.${encodeURIComponent(token)}`, {
        method: 'PATCH',
        body: patch
      });
    } catch (e) {
      // Silently ignore if optional columns have not been migrated yet
      if (!/units_used|units_limit|is_exhausted|last_error|last_used_at/i.test(e.message)) {
        console.warn('[SupabaseDB] Failed updating token telemetry:', e.message);
      }
    }
  }

  // --- Traffic & Usage Analytics ---
  async logTraffic(event = {}) {
    const entry = {
      event_type: String(event.event_type || 'page_view').slice(0, 40),
      actor: String(event.actor || 'anonymous').slice(0, 160),
      path: String(event.path || '/').slice(0, 200),
      ip: String(event.ip || '').slice(0, 80),
      country: String(event.country || '').slice(0, 16),
      device: String(event.device || 'Desktop').slice(0, 24),
      referrer: String(event.referrer || '').slice(0, 300),
      items_count: Math.max(0, parseInt(event.items_count, 10) || 0),
      status: String(event.status || 'ok').slice(0, 40),
      duration_ms: Math.max(0, parseInt(event.duration_ms, 10) || 0),
      created_at: new Date().toISOString()
    };

    this.recentTrafficBuffer.unshift(entry);
    if (this.recentTrafficBuffer.length > 300) {
      this.recentTrafficBuffer.length = 300;
    }

    if (!this.isConfigured() || !this.trafficTableAvailable) return;

    try {
      await this.request('sorot_traffic', {
        method: 'POST',
        body: entry
      });
    } catch (e) {
      if (/sorot_traffic|relation|does not exist|schema cache/i.test(e.message)) {
        this.trafficTableAvailable = false;
      } else {
        console.warn('[SupabaseDB] Failed to log traffic:', e.message);
      }
    }
  }

  _toWibDateKey(isoOrTs) {
    const ms = typeof isoOrTs === 'number' ? isoOrTs : new Date(isoOrTs || Date.now()).getTime();
    return new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 10);
  }

  async getTrafficAnalytics(days = 7) {
    const numDays = Math.min(30, Math.max(1, parseInt(days, 10) || 7));
    const cutoffIso = new Date(Date.now() - numDays * 24 * 3600 * 1000).toISOString();

    let rows = this.recentTrafficBuffer;
    let tableReady = false;

    if (this.isConfigured()) {
      try {
        const dbRows = await this.request(
          `sorot_traffic?created_at=gte.${encodeURIComponent(cutoffIso)}&select=*&order=created_at.desc&limit=2500`
        );
        if (Array.isArray(dbRows)) {
          rows = dbRows;
          tableReady = true;
          this.trafficTableAvailable = true;
        }
      } catch (e) {
        if (/sorot_traffic|relation|does not exist|schema cache/i.test(e.message)) {
          this.trafficTableAvailable = false;
          tableReady = false;
        } else {
          console.warn('[SupabaseDB] Failed querying traffic:', e.message);
        }
      }
    }

    const todayKey = this._toWibDateKey(Date.now());
    const dailyMap = new Map();
    for (let i = numDays - 1; i >= 0; i--) {
      const dKey = this._toWibDateKey(Date.now() - i * 24 * 3600 * 1000);
      dailyMap.set(dKey, {
        date: dKey,
        label: dKey.slice(5),
        visits: 0,
        uniqueSet: new Set(),
        scrapes: 0,
        videos: 0
      });
    }

    const allUnique7d = new Set();
    const todayUnique = new Set();
    const countryCounts = new Map();
    const deviceCounts = { Desktop: 0, Mobile: 0 };
    const eventCounts = {};

    let todayVisits = 0;
    let todayScrapes = 0;
    let todayVideos = 0;
    let totalVisits7d = 0;
    let totalScrapes7d = 0;
    let totalVideos7d = 0;

    for (const row of rows) {
      const dKey = this._toWibDateKey(row.created_at);
      const bucket = dailyMap.get(dKey);
      const evType = row.event_type || 'page_view';
      const actorKey = row.actor || row.ip || 'anonymous';
      const isScrape = evType === 'scrape_urls' || evType === 'scrape_profile';
      const isVisit = evType === 'page_view';

      eventCounts[evType] = (eventCounts[evType] || 0) + 1;

      if (row.device === 'Mobile') deviceCounts.Mobile++;
      else deviceCounts.Desktop++;

      const country = row.country || 'Unknown';
      countryCounts.set(country, (countryCounts.get(country) || 0) + 1);

      if (bucket) {
        bucket.uniqueSet.add(actorKey);
        allUnique7d.add(actorKey);
        if (isVisit) {
          bucket.visits++;
          totalVisits7d++;
        }
        if (isScrape) {
          bucket.scrapes++;
          totalScrapes7d++;
          if (row.status === 'ok') {
            const cnt = row.items_count || 0;
            bucket.videos += cnt;
            totalVideos7d += cnt;
          }
        }
      }

      if (dKey === todayKey) {
        todayUnique.add(actorKey);
        if (isVisit) todayVisits++;
        if (isScrape) {
          todayScrapes++;
          if (row.status === 'ok') todayVideos += (row.items_count || 0);
        }
      }
    }

    const dailySeries = Array.from(dailyMap.values()).map(d => ({
      date: d.date,
      label: d.label,
      visits: d.visits,
      uniqueVisitors: d.uniqueSet.size,
      scrapes: d.scrapes,
      videos: d.videos
    }));

    const topCountries = Array.from(countryCounts.entries())
      .map(([country, count]) => ({ country, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    return {
      tableReady,
      supabaseConfigured: this.isConfigured(),
      days: numDays,
      today: {
        visits: todayVisits,
        uniqueVisitors: todayUnique.size,
        scrapes: todayScrapes,
        videos: todayVideos
      },
      totals: {
        visits: totalVisits7d,
        uniqueVisitors: allUnique7d.size,
        scrapes: totalScrapes7d,
        videos: totalVideos7d
      },
      dailySeries,
      topCountries,
      deviceSplit: deviceCounts,
      eventBreakdown: eventCounts,
      recentEvents: rows.slice(0, 40)
    };
  }

  // --- Admin Contact Upgrade Settings ---
  normalizeContactSettings(raw = {}) {
    const type = raw.type === 'url' ? 'url' : 'whatsapp';
    const whatsappNumber = normalizeWhatsappNumber(raw.whatsappNumber || '');
    let customUrl = String(raw.customUrl || '').trim();
    if (customUrl && !/^(https?:\/\/|mailto:|tel:)/i.test(customUrl)) {
      customUrl = `https://${customUrl}`;
    }
    const buttonLabel = String(raw.buttonLabel || '').trim() || DEFAULT_CONTACT_SETTINGS.buttonLabel;
    const messageTemplate = String(raw.messageTemplate || '').trim() || DEFAULT_CONTACT_SETTINGS.messageTemplate;
    return {
      type,
      whatsappNumber,
      customUrl,
      buttonLabel: buttonLabel.slice(0, 80),
      messageTemplate: messageTemplate.slice(0, 400)
    };
  }

  async getContactSettings() {
    if (!this.isConfigured()) {
      return this.contactSettingsCache;
    }

    // Primary: sorot_settings table
    try {
      const rows = await this.request(`sorot_settings?key=eq.contact_upgrade&select=value&limit=1`);
      if (Array.isArray(rows) && rows[0]?.value) {
        this.contactSettingsCache = this.normalizeContactSettings(rows[0].value);
        return this.contactSettingsCache;
      }
    } catch (e) {
      // Fallback: hidden __config__:contact_upgrade row in sorot_users
      if (/sorot_settings|relation|does not exist|schema cache/i.test(e.message)) {
        try {
          const fallbackRow = await this.getUser('__config__:contact_upgrade');
          if (fallbackRow?.notes) {
            const parsed = JSON.parse(fallbackRow.notes);
            this.contactSettingsCache = this.normalizeContactSettings(parsed);
            return this.contactSettingsCache;
          }
        } catch (err2) {}
      }
    }

    // Fallback check even if sorot_settings exists but is empty
    try {
      const fallbackRow = await this.getUser('__config__:contact_upgrade');
      if (fallbackRow?.notes) {
        const parsed = JSON.parse(fallbackRow.notes);
        this.contactSettingsCache = this.normalizeContactSettings(parsed);
        return this.contactSettingsCache;
      }
    } catch (e) {}

    return this.contactSettingsCache;
  }

  async saveContactSettings(raw = {}) {
    const normalized = this.normalizeContactSettings(raw);
    this.contactSettingsCache = normalized;

    if (!this.isConfigured()) {
      return normalized;
    }

    try {
      await this.request('sorot_settings', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: {
          key: 'contact_upgrade',
          value: normalized,
          updated_at: new Date().toISOString()
        }
      });
      return normalized;
    } catch (e) {
      if (/sorot_settings|relation|does not exist|schema cache/i.test(e.message)) {
        const existing = await this.getUser('__config__:contact_upgrade');
        const nowIso = new Date().toISOString();
        if (existing) {
          await this.request(`sorot_users?email=eq.${encodeURIComponent('__config__:contact_upgrade')}`, {
            method: 'PATCH',
            body: { notes: JSON.stringify(normalized), last_seen: nowIso }
          });
        } else {
          await this.request('sorot_users', {
            method: 'POST',
            body: {
              email: '__config__:contact_upgrade',
              name: 'System Config',
              quota_used: 0,
              quota_max: 0,
              is_unlimited: false,
              is_blocked: true,
              notes: JSON.stringify(normalized),
              first_seen: nowIso,
              last_seen: nowIso
            }
          });
        }
        return normalized;
      }
      throw e;
    }
  }
}

module.exports = new SupabaseDB();
