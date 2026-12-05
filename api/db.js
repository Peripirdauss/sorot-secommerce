/**
 * Lightweight Supabase PostgREST client using built-in Node 18+ fetch.
 * Keeps Render Free Tier builds fast with zero extra npm dependencies.
 */

class SupabaseDB {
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
    return Array.isArray(rows) ? rows : [];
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
}

module.exports = new SupabaseDB();
