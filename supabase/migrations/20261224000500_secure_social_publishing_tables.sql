-- Social publishing records are accessed through the authenticated OLISKEY Lab server.
-- Keep direct PostgREST access closed; the server uses its protected database connection.
alter table public.social_posts enable row level security;
alter table public.post_targets enable row level security;
alter table public.publishing_attempts enable row level security;
alter table public.social_publishing_settings enable row level security;
alter function public.set_social_updated_at() set search_path = public;
