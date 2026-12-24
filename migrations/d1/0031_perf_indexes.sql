-- Performance indexes for hot D1 lookup, cleanup, and sort paths.
-- All statements are idempotent so repeated runs are safe.

create index if not exists automation_submissions_article_created_idx
  on automation_submissions (article_id, created_at);

create index if not exists automation_submissions_created_idx
  on automation_submissions (created_at);

create index if not exists automation_runs_tool_outcome_created_idx
  on automation_runs (tool, outcome, created_at);

create index if not exists idx_notfound_last_seen
  on not_found_log (last_seen desc);

create index if not exists idx_analytics_link_clicks_date
  on analytics_link_clicks (date);

create index if not exists idx_analytics_search_terms_date
  on analytics_search_terms (date);

create index if not exists idx_oauth_consumed_expires
  on oauth_consumed (expires_at);

create index if not exists idx_revoked_sessions_expires
  on revoked_sessions (expires_at);

create index if not exists idx_cloud_oauth_states_created
  on cloud_oauth_states (created_at);

create index if not exists idx_media_created_at
  on media (created_at desc);

create index if not exists idx_articles_cover_media_id
  on articles (cover_media_id);

create index if not exists idx_article_tags_tag_id
  on article_tags (tag_id);
