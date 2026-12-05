-- Sorot by Secommercs - Supabase PostgreSQL Schema
-- Jalankan script ini di Supabase Dashboard -> SQL Editor -> New Query

CREATE TABLE IF NOT EXISTS public.sorot_users (
  email TEXT PRIMARY KEY,
  name TEXT DEFAULT '',
  picture TEXT DEFAULT '',
  google_sub TEXT DEFAULT '',
  auth_provider TEXT NOT NULL DEFAULT 'google',
  password_hash TEXT DEFAULT '',
  quota_used INTEGER NOT NULL DEFAULT 0,
  quota_max INTEGER NOT NULL DEFAULT 50,
  is_unlimited BOOLEAN NOT NULL DEFAULT FALSE,
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT DEFAULT '',
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.sorot_users ADD COLUMN IF NOT EXISTS auth_provider TEXT NOT NULL DEFAULT 'google';
ALTER TABLE public.sorot_users ADD COLUMN IF NOT EXISTS password_hash TEXT DEFAULT '';

CREATE TABLE IF NOT EXISTS public.sorot_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Akun Browserless',
  token TEXT NOT NULL UNIQUE,
  units_used INTEGER NOT NULL DEFAULT 0,
  units_limit INTEGER NOT NULL DEFAULT 1000,
  is_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
  last_error TEXT DEFAULT '',
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.sorot_tokens ADD COLUMN IF NOT EXISTS units_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.sorot_tokens ADD COLUMN IF NOT EXISTS units_limit INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE public.sorot_tokens ADD COLUMN IF NOT EXISTS is_exhausted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.sorot_tokens ADD COLUMN IF NOT EXISTS last_error TEXT DEFAULT '';
ALTER TABLE public.sorot_tokens ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.sorot_traffic (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type TEXT NOT NULL DEFAULT 'page_view',
  actor TEXT DEFAULT 'anonymous',
  path TEXT DEFAULT '/',
  ip TEXT DEFAULT '',
  country TEXT DEFAULT '',
  device TEXT DEFAULT 'Desktop',
  referrer TEXT DEFAULT '',
  items_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ok',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.sorot_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Index untuk sorting user & traffic terbaru di dashboard admin
CREATE INDEX IF NOT EXISTS idx_sorot_users_last_seen ON public.sorot_users (last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_sorot_traffic_created_at ON public.sorot_traffic (created_at DESC);

-- Aktifkan RLS (Row Level Security) agar tabel aman dari akses langsung browser publik.
-- Backend Node.js menggunakan SUPABASE_SERVICE_ROLE_KEY yang otomatis memiliki akses penuh.
ALTER TABLE public.sorot_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sorot_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sorot_traffic ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sorot_settings ENABLE ROW LEVEL SECURITY;
