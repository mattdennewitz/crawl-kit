/**
 * Reference D1 SQLite schema for standalone crawler projects using `crawl-kit/cf`.
 * Includes `version_tag` and `last_seen_at` on `source_url_seen` for mutable catalog recrawls.
 */
export const CRAWL_OPS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sources (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  homepage_url TEXT NOT NULL,
  ingest_mode TEXT NOT NULL DEFAULT 'pending_discovery',
  feed_url TEXT,
  sitemap_url TEXT,
  crawl_config_json TEXT,
  etag TEXT,
  last_modified TEXT,
  poll_interval_mins INTEGER NOT NULL DEFAULT 180,
  next_poll_at TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_success_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sources_poll
  ON sources (ingest_mode, next_poll_at);

CREATE TABLE IF NOT EXISTS source_url_seen (
  source_slug TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  version_tag TEXT,
  last_seen_at TEXT,
  PRIMARY KEY (source_slug, url_hash)
);

CREATE INDEX IF NOT EXISTS idx_url_seen_pruning
  ON source_url_seen (first_seen_at);

CREATE INDEX IF NOT EXISTS idx_url_seen_last_seen
  ON source_url_seen (last_seen_at, first_seen_at);

CREATE TABLE IF NOT EXISTS domain_crawl_state (
  hostname TEXT PRIMARY KEY,
  last_fetched_at TEXT NOT NULL,
  min_delay_ms INTEGER NOT NULL DEFAULT 1500
);

CREATE TABLE IF NOT EXISTS daily_budgets (
  budget_date TEXT NOT NULL,
  service TEXT NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  limit_count INTEGER NOT NULL DEFAULT 250,
  PRIMARY KEY (budget_date, service)
);
`.trim();
