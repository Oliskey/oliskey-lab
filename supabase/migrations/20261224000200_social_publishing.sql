-- Scheduled social publishing foundation. Tokens are stored encrypted by the application, never in plain text.
alter table social_accounts
  add column if not exists platform_account_id text,
  add column if not exists encrypted_access_token text,
  add column if not exists encrypted_refresh_token text,
  add column if not exists token_expires_at timestamptz,
  add column if not exists granted_scopes text[] not null default '{}',
  add column if not exists connected_at timestamptz,
  add column if not exists disconnected_at timestamptz;

create table if not exists social_posts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations(id) on delete cascade,
  created_by uuid not null references users(id) on delete restrict,
  title text not null default '',
  caption text not null default '',
  media jsonb not null default '[]'::jsonb,
  timezone text not null default 'Africa/Lagos',
  status text not null default 'draft' check (status in ('draft','scheduled','publishing','published','partially_published','failed','cancelled')),
  approved_at timestamptz,
  created_with_ai boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists social_posts_org_created on social_posts(org_id, created_at desc);
create index if not exists social_posts_org_status on social_posts(org_id, status);

create table if not exists post_targets (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations(id) on delete cascade,
  post_id uuid not null references social_posts(id) on delete cascade,
  platform text not null,
  account_platform_id text,
  caption text not null default '',
  hashtags text[] not null default '{}',
  scheduled_at timestamptz not null,
  published_at timestamptz,
  provider_post_id text,
  status text not null default 'scheduled' check (status in ('scheduled','publishing','published','failed','cancelled','needs_attention')),
  attempts integer not null default 0,
  next_retry_at timestamptz,
  last_error text,
  locked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (org_id, platform) references social_accounts(org_id, platform) on delete cascade
);
create index if not exists post_targets_due on post_targets(scheduled_at) where status = 'scheduled';
create index if not exists post_targets_org_schedule on post_targets(org_id, scheduled_at desc);
create unique index if not exists post_targets_unique_post_account on post_targets(post_id, platform, coalesce(account_platform_id, ''));

create table if not exists publishing_attempts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations(id) on delete cascade,
  target_id uuid not null references post_targets(id) on delete cascade,
  attempt_number integer not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  result_status text not null check (result_status in ('started','succeeded','failed')),
  error_code text,
  error_message text,
  provider_post_id text,
  created_at timestamptz not null default now()
);
create index if not exists publishing_attempts_target on publishing_attempts(target_id, created_at desc);

create table if not exists social_publishing_settings (
  org_id uuid primary key references organisations(id) on delete cascade,
  timezone text not null default 'Africa/Lagos',
  auto_publish_enabled boolean not null default true,
  default_days smallint[] not null default '{1,2,3,4,5}',
  default_times time[] not null default '{09:00,13:00,18:00}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Keep updated_at reliable even when a worker updates a row.
create or replace function set_social_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists social_posts_updated_at on social_posts;
create trigger social_posts_updated_at before update on social_posts for each row execute function set_social_updated_at();
drop trigger if exists post_targets_updated_at on post_targets;
create trigger post_targets_updated_at before update on post_targets for each row execute function set_social_updated_at();
