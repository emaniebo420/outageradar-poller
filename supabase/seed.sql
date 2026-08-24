-- OutageRadar — starter vendor library (Phase 1)
--
-- Deliberately a small, verified-first batch (11 vendors) instead of a padded
-- list of guesses. Add more anytime with the same INSERT pattern — that's the
-- whole point of the auto-detect design: a new vendor is a data row, not a
-- code change. Run once, after schema.sql.

insert into vendors (slug, name, category, status_page_url, platform_type, resolved_api_path) values
  ('openai',       'OpenAI',       'ai',             'https://status.openai.com',        'statuspage', '/api/v2/summary.json'),
  ('cloudflare',   'Cloudflare',   'infrastructure', 'https://www.cloudflarestatus.com',  'statuspage', '/api/v2/summary.json'),
  ('github',       'GitHub',       'dev-tools',      'https://www.githubstatus.com',      'statuspage', '/api/v2/summary.json'),
  ('slack',        'Slack',        'comms',          'https://status.slack.com',          'auto',       null),
  ('vercel',       'Vercel',       'hosting',        'https://www.vercel-status.com',     'auto',       null),
  ('zoom',         'Zoom',         'comms',          'https://status.zoom.us',            'auto',       null),
  ('heroku',       'Heroku',       'hosting',        'https://status.heroku.com',         'auto',       null),
  ('datadog',      'Datadog',      'monitoring',     'https://status.datadoghq.com',      'auto',       null),
  ('netlify',      'Netlify',      'hosting',        'https://www.netlifystatus.com',     'auto',       null),
  ('digitalocean', 'DigitalOcean', 'hosting',        'https://status.digitalocean.com',   'auto',       null),
  ('stripe',       'Stripe',       'payments',       'https://status.stripe.com',         'unverified', null)
on conflict (slug) do nothing;

-- Note on 'stripe': status.stripe.com is a client-rendered page and does not
-- serve /api/v2/summary.json — confirmed by a direct check during research
-- (HTTP 404). It's seeded anyway because it's the vendor most teams will look
-- for first. The poller will try its standard candidate patterns, fail
-- cleanly, and mark it 'unverified' with a logged reason rather than
-- reporting a wrong status. Treat this as a known follow-up: find Stripe's
-- real status data source, or add an HTML-change-detection fallback for it
-- specifically (out of scope for this poller — see the Playbook's "explicitly
-- out of scope" note on arbitrary scraping).
--
-- The other 8 non-'statuspage' rows are well-known Atlassian Statuspage users
-- (confirmed via public status-page directories) but weren't individually
-- live-tested against their JSON endpoint this session — platform_type
-- 'auto' means the poller resolves and self-corrects this on its first run
-- rather than trusting an unverified assumption.
