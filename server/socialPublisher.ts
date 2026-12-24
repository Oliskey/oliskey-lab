import dns from 'node:dns/promises';
import { isPrivateAddress } from './fetchSafe.js';
import { q, tx } from './db/index.js';
import { decryptSocialToken, encryptSocialToken } from './socialOAuth.js';

const META_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
type Media = { url: string; type: 'image' | 'video' };
class PublishError extends Error { constructor(message: string, readonly retryable = false) { super(message); } }

async function jsonRequest(url: string, init?: RequestInit): Promise<any> {
  let response: Response;
  try { response = await fetch(url, init); } catch { throw new PublishError('Could not reach the social platform. It will be retried.', true); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new PublishError(data?.error?.message || data?.message || `The social platform returned HTTP ${response.status}.`, response.status === 429 || response.status >= 500);
  return data;
}
async function formRequest(url: string, values: Record<string,string>, token?: string) {
  const body = new URLSearchParams(values);
  if (token) body.set('access_token', token);
  return jsonRequest(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
}
function captionText(caption: string, hashtags: string[]) { return [caption.trim(), hashtags.join(' ')].filter(Boolean).join('\n\n').slice(0, 5000); }

async function publicMedia(raw: string): Promise<{ bytes: Buffer; type: string }> {
  let url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new PublishError('Media must be hosted at a public HTTPS address.');
  for (let hop = 0; hop < 4; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await dns.lookup(host, { all: true }).catch(() => []);
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new PublishError('The media address is not a safe public website.');
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000) }).catch(() => { throw new PublishError('Could not download the video file.', true); });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      url = new URL(response.headers.get('location')!, url);
      if (url.protocol !== 'https:') throw new PublishError('Media redirects must stay on HTTPS.');
      continue;
    }
    if (!response.ok) throw new PublishError(`Could not download the media file (HTTP ${response.status}).`, response.status >= 500);
    const type = response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
    if (!type.startsWith('video/')) throw new PublishError('YouTube requires a video file. Choose an MP4 or another supported video.');
    const length = Number(response.headers.get('content-length') || 0);
    const maxBytes = 150 * 1024 * 1024;
    if (length > maxBytes) throw new PublishError('This video is larger than the current 150 MB upload limit.');
    const reader = response.body?.getReader();
    if (!reader) throw new PublishError('The video file could not be read.');
    const chunks: Uint8Array[] = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { await reader.cancel(); throw new PublishError('This video is larger than the current 150 MB upload limit.'); }
      chunks.push(value);
    }
    return { bytes: Buffer.concat(chunks), type };
  }
  throw new PublishError('The media address redirects too many times.');
}

async function googleAccessToken(account: any): Promise<string> {
  let access = decryptSocialToken(account.encrypted_access_token);
  if (account.token_expires_at && new Date(account.token_expires_at).getTime() < Date.now() + 120_000) {
    if (!account.encrypted_refresh_token) throw new PublishError('The Google connection has expired. Reconnect the account.');
    const refresh = decryptSocialToken(account.encrypted_refresh_token);
    const id = process.env.SOCIAL_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
    const secret = process.env.SOCIAL_GOOGLE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
    if (!id || !secret) throw new PublishError('Google publishing is not configured.');
    const token = await jsonRequest('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: 'refresh_token' }),
    });
    access = token.access_token;
    await q('update social_accounts set encrypted_access_token=$3, token_expires_at=$4 where org_id=$1 and platform=$2',
      [account.org_id, account.platform, encryptSocialToken(access), new Date(Date.now() + Number(token.expires_in || 3600) * 1000)]);
  }
  return access;
}

async function publishFacebook(account: any, caption: string, media: Media[]): Promise<string> {
  const token = decryptSocialToken(account.encrypted_access_token);
  const id = encodeURIComponent(account.platform_account_id);
  let result: any;
  if (media.length > 1) throw new PublishError('Facebook multi-image posts are not enabled yet. Use one image or one video.');
  if (media[0]?.type === 'image') result = await formRequest(`https://graph.facebook.com/${META_VERSION}/${id}/photos`, { url: media[0].url, caption }, token);
  else if (media[0]?.type === 'video') result = await formRequest(`https://graph.facebook.com/${META_VERSION}/${id}/videos`, { file_url: media[0].url, description: caption }, token);
  else result = await formRequest(`https://graph.facebook.com/${META_VERSION}/${id}/feed`, { message: caption }, token);
  const postId = result.post_id || result.id;
  if (!postId) throw new PublishError('Facebook did not confirm that the post was created.', true);
  return String(postId);
}

async function publishInstagram(account: any, caption: string, media: Media[]): Promise<string> {
  if (media.length !== 1) throw new PublishError('Instagram publishing needs exactly one image or one video for each post.');
  const token = decryptSocialToken(account.encrypted_access_token);
  const id = encodeURIComponent(account.platform_account_id);
  const values: Record<string,string> = { caption };
  if (media[0].type === 'image') values.image_url = media[0].url;
  else { values.video_url = media[0].url; values.media_type = 'REELS'; }
  const container = await formRequest(`https://graph.facebook.com/${META_VERSION}/${id}/media`, values, token);
  if (!container.id) throw new PublishError('Instagram did not create a media container.', true);
  let ready = false;
  for (let i = 0; i < 20; i++) {
    const status = await jsonRequest(`https://graph.facebook.com/${META_VERSION}/${container.id}?fields=status_code&access_token=${encodeURIComponent(token)}`);
    if (status.status_code === 'FINISHED') { ready = true; break; }
    if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') throw new PublishError('Instagram could not process this media. Check the file and try again.');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (!ready) throw new PublishError('Instagram is still processing this media. It will be retried.', true);
  const published = await formRequest(`https://graph.facebook.com/${META_VERSION}/${id}/media_publish`, { creation_id: container.id }, token);
  if (!published.id) throw new PublishError('Instagram did not confirm the post.', true);
  return String(published.id);
}

async function publishLinkedIn(account: any, caption: string, media: Media[]): Promise<string> {
  if (media.length) throw new PublishError('LinkedIn image and video uploads need a media registration flow. Text posts are supported now.');
  const token = decryptSocialToken(account.encrypted_access_token);
  const author = String(account.platform_account_id).startsWith('urn:') ? account.platform_account_id : `urn:li:person:${account.platform_account_id}`;
  const result = await jsonRequest('https://api.linkedin.com/rest/posts', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'LinkedIn-Version': process.env.LINKEDIN_API_VERSION || '202601', 'X-Restli-Protocol-Version': '2.0.0' },
    body: JSON.stringify({ author, commentary: caption, visibility: 'PUBLIC', distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false }),
  });
  return String(result.id || 'created');
}

async function publishYouTube(account: any, title: string, caption: string, media: Media[]): Promise<string> {
  if (media.length !== 1 || media[0].type !== 'video') throw new PublishError('YouTube needs one video file. Add a video to this post.');
  const token = await googleAccessToken(account);
  const file = await publicMedia(media[0].url);
  const metadata = { snippet: { title: (title || caption.split('\n')[0] || 'New video').slice(0, 100), description: caption.slice(0, 5000), categoryId: '22' }, status: { privacyStatus: 'public' } };
  const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': file.type, 'X-Upload-Content-Length': String(file.bytes.length) },
    body: JSON.stringify(metadata),
  }).catch(() => { throw new PublishError('Could not start the YouTube upload.', true); });
  const uploadUrl = start.headers.get('location');
  if (!start.ok || !uploadUrl) {
    const body = await start.text().catch(() => '');
    throw new PublishError(body.slice(0, 300) || 'YouTube rejected the upload request.', start.status === 429 || start.status >= 500);
  }
  const uploaded = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type, 'Content-Length': String(file.bytes.length) }, body: file.bytes }).catch(() => { throw new PublishError('The YouTube upload connection failed.', true); });
  const result = await uploaded.json().catch(() => ({}));
  if (!uploaded.ok || !result.id) throw new PublishError(result.error?.message || 'YouTube did not confirm the video upload.', uploaded.status === 429 || uploaded.status >= 500);
  return String(result.id);
}

async function publishGoogleBusiness(account: any, caption: string, media: Media[]): Promise<string> {
  const token = await googleAccessToken(account);
  const location = String(account.platform_account_id);
  const body: any = { languageCode: 'en', summary: caption.slice(0, 1500), topicType: 'STANDARD' };
  if (media.length) body.media = media.slice(0, 1).map((item) => ({ mediaFormat: item.type === 'video' ? 'VIDEO' : 'PHOTO', sourceUrl: item.url }));
  const result = await jsonRequest(`https://mybusiness.googleapis.com/v4/${location}/localPosts`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!result.name) throw new PublishError('Google Business Profile did not confirm the post.', true);
  return String(result.name);
}

async function publishOne(row: any): Promise<string> {
  const caption = captionText(row.caption, row.hashtags || []);
  const media = (row.media || []) as Media[];
  if (row.platform === 'facebook') return publishFacebook(row, caption, media);
  if (row.platform === 'instagram') return publishInstagram(row, caption, media);
  if (row.platform === 'linkedin') return publishLinkedIn(row, caption, media);
  if (row.platform === 'youtube') return publishYouTube(row, row.title || '', caption, media);
  if (row.platform === 'google') return publishGoogleBusiness(row, caption, media);
  if (row.platform === 'tiktok') throw new PublishError('TikTok direct publishing needs the approved Content Posting API and the creator privacy choices shown before each post. This connection is saved, but automatic TikTok publishing is not enabled yet.');
  throw new PublishError('This account type does not support automatic feed posts.');
}

async function refreshParentPost(postId: string, orgId: string) {
  const counts = (await q(`select count(*)::int total,
    count(*) filter (where status='published')::int published,
    count(*) filter (where status in ('failed','needs_attention'))::int failed,
    count(*) filter (where status in ('scheduled','publishing'))::int pending
    from post_targets where post_id=$1 and org_id=$2`, [postId, orgId])).rows[0];
  const status = counts.total && counts.published === counts.total ? 'published'
    : counts.published > 0 ? 'partially_published'
    : counts.failed > 0 && counts.pending === 0 ? 'failed'
    : 'scheduled';
  await q('update social_posts set status=$3 where id=$1 and org_id=$2', [postId, orgId, status]);
}

export async function publishDueSocialTargets(limit = 3): Promise<{ claimed: number; published: number; failed: number; needsAttention: number }> {
  const ids = await tx(async (client) => {
    const result = await client.query(`with due as (
      select t.id from post_targets t
      left join social_publishing_settings s on s.org_id=t.org_id
      where ((t.status='scheduled' and t.scheduled_at <= now()) or (t.status='failed' and t.next_retry_at <= now()))
        and t.attempts < 3 and coalesce(s.auto_publish_enabled,true)=true
      order by t.scheduled_at asc
      for update of t skip locked
      limit $1
    )
    update post_targets t set status='publishing', attempts=t.attempts+1, locked_at=now(), next_retry_at=null
    from due where t.id=due.id returning t.id`, [limit]);
    return result.rows.map((r: any) => r.id);
  });
  if (!ids.length) return { claimed: 0, published: 0, failed: 0, needsAttention: 0 };
  const rows = (await q(`select t.*, p.title, p.media, p.timezone, a.platform_account_id, a.encrypted_access_token,
    a.encrypted_refresh_token, a.token_expires_at
    from post_targets t join social_posts p on p.id=t.post_id and p.org_id=t.org_id
    join social_accounts a on a.org_id=t.org_id and a.platform=t.platform
    where t.id = any($1::uuid[])`, [ids])).rows;
  let published = 0, failed = 0, needsAttention = 0;
  for (const row of rows) {
    const attempt = (await q(`insert into publishing_attempts (org_id,target_id,attempt_number,result_status)
      values ($1,$2,$3,'started') returning id`, [row.org_id, row.id, row.attempts])).rows[0].id;
    try {
      if (row.status !== 'publishing' || !row.encrypted_access_token) throw new PublishError('The connected account is no longer available.');
      const providerId = await publishOne(row);
      await tx(async (client) => {
        await client.query(`update post_targets set status='published', published_at=now(), provider_post_id=$2, last_error=null, locked_at=null where id=$1`, [row.id, providerId]);
        await client.query(`update publishing_attempts set result_status='succeeded', finished_at=now(), provider_post_id=$2 where id=$1`, [attempt, providerId]);
      });
      published++;
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'Publishing failed.';
      const retryable = error instanceof PublishError && error.retryable;
      const canRetry = retryable && Number(row.attempts) < 3;
      const status = canRetry ? 'failed' : 'needs_attention';
      const retryMinutes = Math.min(60, 5 * 2 ** Math.max(0, Number(row.attempts) - 1));
      await tx(async (client) => {
        await client.query(`update post_targets set status=$2, last_error=$3, next_retry_at=case when $2='failed' then now() + ($4 || ' minutes')::interval else null end, locked_at=null where id=$1`,
          [row.id, status, message, String(retryMinutes)]);
        await client.query(`update publishing_attempts set result_status='failed', finished_at=now(), error_message=$2 where id=$1`, [attempt, message]);
      });
      if (canRetry) failed++; else needsAttention++;
    }
    await refreshParentPost(row.post_id, row.org_id);
  }
  return { claimed: ids.length, published, failed, needsAttention };
}
