# OLISKEY Lab social publishing setup

This guide is for the OLISKEY Lab production project. Never paste provider secrets into chat, source code, or GitHub.

## Already configured in Vercel

- `SOCIAL_TOKEN_ENCRYPTION_KEY` — AES-256-GCM key used to encrypt social access and refresh tokens. Keep it unchanged. Rotating it without re-encrypting stored tokens will disconnect every saved social account.
- `CRON_SECRET` — authenticates the scheduled publisher endpoint.

Both are production-only sensitive environment variables.

## Provider credentials still required

Add these in Vercel → Project → Settings → Environment Variables. Set the target to Production.

| Provider | Environment variables | OAuth callback |
| --- | --- | --- |
| Meta (Facebook Pages + Instagram) | `META_APP_ID`, `META_APP_SECRET` | `https://lab.oliskey.com/api/social/facebook/callback` and `https://lab.oliskey.com/api/social/instagram/callback` |
| TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `https://lab.oliskey.com/api/social/tiktok/callback` |
| LinkedIn | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `https://lab.oliskey.com/api/social/linkedin/callback` |
| YouTube | Existing `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://lab.oliskey.com/api/social/youtube/callback` |
| Google Business Profile | Existing `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://lab.oliskey.com/api/social/google/callback` |

Google's OAuth consent screen must include the YouTube upload/read scopes and Business Profile `business.manage` scope. Enable YouTube Data API v3 and the Business Profile APIs in the Google Cloud project. Google may require app verification or Business Profile API access approval.

## Provider app requirements

- **Facebook:** create a Meta developer app and request Page publishing permissions. The owner connects a Page they manage.
- **Instagram:** connect an Instagram Professional account (Business or Creator) linked to a Facebook Page. Consumer/personal Instagram accounts cannot use this publishing flow.
- **TikTok:** add the Content Posting API and request `video.publish`. Direct posting stays disabled until OLISKEY passes TikTok's audit and the app shows the creator's current privacy and interaction choices before each post. The current build can connect the TikTok account but does not schedule direct TikTok posts.
- **LinkedIn:** the current publishing adapter posts as the signed-in member and supports text posts. Company Page publishing needs the approved organization permission and a separate organization-account connection.
- **YouTube:** scheduled publishing requires a video file and the `youtube.upload` OAuth scope.
- **Google Business Profile:** posts are local updates for a connected Business Profile location, not general social feed posts. The Google project must be allowed to use the Business Profile APIs.
- **WhatsApp Business:** this is a customer-messaging channel, not a public social feed. It is not a target in the social post scheduler.

## Current product limits

- One connected account per platform per business at present.
- Meta and Google Business Profile connection currently expects one eligible Page/location. If the Google or Meta login manages several eligible Pages or locations, the connection asks the owner to narrow it to one; a picker is not implemented yet.
- Media must be hosted at a public HTTPS URL. The planner does not yet upload files from the phone into OLISKEY storage.
- LinkedIn currently supports text-only scheduled posts.
- TikTok direct publishing is not enabled until app audit and creator-choice UI are complete.

## Background schedule

The publishing endpoint is `GET /api/internal/social-publish`. It requires `Authorization: Bearer <CRON_SECRET>`; it must never be exposed as an unauthenticated endpoint.

The Vercel schedule is configured for every 15 minutes to fit the project's Hobby plan. Hobby schedules can have a 15-minute timing window, so a post can be published up to 15 minutes after its selected time. A more exact minute-level schedule needs a supported higher plan or a separate always-on scheduler.

## Phone uploads and bulk weekly queue

OLISKEY Lab stores customer post media in the Supabase Storage bucket named `social-media`. The bucket is public for platform delivery, but upload permissions are not public: the server creates short-lived signed upload URLs after checking the signed-in business and file details.

Add one server-only Supabase key in Vercel → Project → Settings → Environment Variables:

- Name: `SUPABASE_SECRET_KEY` (recommended) or `SUPABASE_SERVICE_ROLE_KEY` (legacy service-role key)
- Value: the project's secret key from Supabase Dashboard → Project Settings → API Keys
- Target: Production (and Preview only if you intend to test uploads there)

Never put this key in a `VITE_*` variable, browser code, GitHub, or a public message. It must remain server-side. The project URL is already configured as `SUPABASE_URL`.

The planner accepts JPG, PNG, WebP, GIF, MP4, MOV and WebM files up to 150 MB, subject to the Supabase project's own storage limits. Uploads are stored under the business organisation ID. The public file URL is then passed to the selected social platform.

The bulk queue accepts up to 30 different posts per batch and 150 platform destinations total. Each queued post has its own date/time and can have its own AI-generated caption and hashtags for each selected platform. The server validates all posts and connected accounts, then saves the batch in one database transaction.

## Publishing schedule timing

The current Vercel Schedules configuration checks for due posts every 15 minutes. A selected post may therefore be published up to about 15 minutes after its chosen time. Vercel's Hobby Schedules allowance is up to 5,000 runs per month; a 15-minute schedule uses about 2,880 runs in a 30-day month. A one-minute schedule would exceed that allowance. See Vercel's [Schedules migration and pricing notes](https://vercel.com/changelog/vercel-cron-jobs-will-migrate-to-schedules).
