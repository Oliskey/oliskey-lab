-- Allow the same approved content to publish to one account at several times during the week.
drop index if exists post_targets_unique_post_account;
create unique index if not exists post_targets_unique_post_slot
  on post_targets(post_id, platform, scheduled_at);
create index if not exists post_targets_retry_due
  on post_targets(next_retry_at)
  where status = 'failed' and next_retry_at is not null;
