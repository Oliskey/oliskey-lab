import crypto from 'node:crypto';
import type { SocialPlatform } from '../shared/types.js';

export type OAuthSocialPlatform = 'facebook' | 'instagram' | 'tiktok' | 'youtube' | 'linkedin' | 'google';
export interface SocialOAuthResult {
  accountId: string; handle: string; accessToken: string; refreshToken: string | null; expiresAt: Date | null; scopes: string[];
}
const META_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
function config(platform: OAuthSocialPlatform) {
  if (platform === 'facebook' || platform === 'instagram') return { id: process.env.META_APP_ID, secret: process.env.META_APP_SECRET };
  if (platform === 'tiktok') return { id: process.env.TIKTOK_CLIENT_KEY, secret: process.env.TIKTOK_CLIENT_SECRET };
  if (platform === 'linkedin') return { id: process.env.LINKEDIN_CLIENT_ID, secret: process.env.LINKEDIN_CLIENT_SECRET };
  return { id: process.env.SOCIAL_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID, secret: process.env.SOCIAL_GOOGLE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET };
}
export function socialPlatformConfigured(platform: SocialPlatform): boolean {
  if (platform === 'whatsapp') return false;
  const c = config(platform as OAuthSocialPlatform);
  return !!(c.id && c.secret && process.env.SOCIAL_TOKEN_ENCRYPTION_KEY);
}
export function encryptSocialToken(value: string): string {
  const raw = process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || '';
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('SOCIAL_TOKEN_ENCRYPTION_KEY must be a 32-byte base64 or 64-character hex key.');
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}
export function decryptSocialToken(value: string): string {
  const raw = process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || '';
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('Social token encryption is not configured.');
  const [iv, tag, data] = value.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}
export function socialAuthorizationUrl(platform: OAuthSocialPlatform, state: string, redirectUri: string): string {
  const c = config(platform); if (!c.id || !c.secret) throw new Error(`${platform} connection is not configured yet.`);
  if (platform === 'facebook' || platform === 'instagram') {
    const scope = platform === 'facebook' ? 'pages_show_list,pages_read_engagement,pages_manage_posts' : 'pages_show_list,pages_read_engagement,instagram_basic,instagram_content_publish';
    const u = new URL(`https://www.facebook.com/${META_VERSION}/dialog/oauth`);
    u.search = new URLSearchParams({ client_id: c.id, redirect_uri: redirectUri, response_type: 'code', state, scope }).toString(); return u.toString();
  }
  if (platform === 'tiktok') {
    const u = new URL('https://www.tiktok.com/v2/auth/authorize/');
    u.search = new URLSearchParams({ client_key: c.id, redirect_uri: redirectUri, response_type: 'code', scope: 'user.info.basic,video.publish', state }).toString(); return u.toString();
  }
  if (platform === 'linkedin') {
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.search = new URLSearchParams({ response_type: 'code', client_id: c.id, redirect_uri: redirectUri, state, scope: 'openid profile w_member_social' }).toString(); return u.toString();
  }
  const scope = platform === 'google' ? 'openid email profile https://www.googleapis.com/auth/business.manage' : 'openid email profile https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({ client_id: c.id, redirect_uri: redirectUri, response_type: 'code', scope, access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true', state }).toString(); return u.toString();
}
async function readJson(url: string, init?: RequestInit): Promise<any> {
  const response = await fetch(url, init); const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || data?.error_description || data?.message || `Social platform returned HTTP ${response.status}.`);
  return data;
}
async function exchangeForm(url: string, body: Record<string, string>) {
  return readJson(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
}
export async function completeSocialOAuth(platform: OAuthSocialPlatform, code: string, redirectUri: string): Promise<SocialOAuthResult> {
  const c = config(platform); if (!c.id || !c.secret) throw new Error(`${platform} connection is not configured yet.`);
  if (platform === 'facebook' || platform === 'instagram') {
    const token = await exchangeForm(`https://graph.facebook.com/${META_VERSION}/oauth/access_token`, { client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri, code });
    const pages = await readJson(`https://graph.facebook.com/${META_VERSION}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(token.access_token)}`);
    const choices = (pages.data || []).filter((p: any) => platform === 'facebook' || p.instagram_business_account?.id);
    if (choices.length !== 1) {
      if (!choices.length) throw new Error(platform === 'instagram' ? 'No Instagram professional account linked to a Facebook Page was found. Link one and try again.' : 'No Facebook Page you manage was found. Check its Page access and try again.');
      throw new Error('You manage more than one eligible account. Disconnect the extra accounts temporarily and try again; account selection is being added.');
    }
    const page = choices[0]; const account = platform === 'facebook' ? page : page.instagram_business_account;
    return { accountId: String(account.id), handle: String(platform === 'facebook' ? page.name : account.username || account.id), accessToken: page.access_token, refreshToken: null, expiresAt: null,
      scopes: platform === 'facebook' ? ['pages_show_list','pages_read_engagement','pages_manage_posts'] : ['pages_show_list','pages_read_engagement','instagram_basic','instagram_content_publish'] };
  }
  if (platform === 'tiktok') {
    const tokenResponse = await exchangeForm('https://open.tiktokapis.com/v2/oauth/token/', { client_key: c.id, client_secret: c.secret, code, grant_type: 'authorization_code', redirect_uri: redirectUri });
    const token = tokenResponse.data || tokenResponse;
    if (!token.access_token) throw new Error(tokenResponse.error?.message || 'TikTok did not return an access token.');
    const profile = await readJson('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name', { headers: { Authorization: `Bearer ${token.access_token}` } });
    const user = profile.data?.user; if (!user?.open_id) throw new Error('TikTok did not return an account ID.');
    return { accountId: user.open_id, handle: user.display_name || user.open_id, accessToken: token.access_token, refreshToken: token.refresh_token || null,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null, scopes: String(token.scope || 'user.info.basic,video.publish').split(',') };
  }
  if (platform === 'linkedin') {
    const token = await exchangeForm('https://www.linkedin.com/oauth/v2/accessToken', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: c.id, client_secret: c.secret });
    const profile = await readJson('https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${token.access_token}` } });
    if (!profile.sub) throw new Error('LinkedIn did not return an account ID.');
    return { accountId: profile.sub, handle: profile.name || profile.email || profile.sub, accessToken: token.access_token, refreshToken: token.refresh_token || null,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null, scopes: ['openid','profile','w_member_social'] };
  }
  const token = await exchangeForm('https://oauth2.googleapis.com/token', { code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  if (platform === 'google') {
    const accounts = await readJson('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', { headers: { Authorization: `Bearer ${token.access_token}` } });
    const accountList = accounts.accounts || [];
    if (!accountList.length) throw new Error('No Google Business Profile account was found for this Google login.');
    if (accountList.length !== 1) throw new Error('This Google login manages more than one Business Profile account. Connect an account with one location for now.');
    const accountName = accountList[0].name;
    const locations = await readJson(`https://mybusinessbusinessinformation.googleapis.com/v1/${accountName}/locations?readMask=name,title&pageSize=100`, { headers: { Authorization: `Bearer ${token.access_token}` } });
    const locationList = locations.locations || [];
    if (locationList.length !== 1) throw new Error(locationList.length ? 'This Business Profile account has more than one location. Location selection is being added.' : 'No Google Business Profile location was found.');
    return { accountId: `${accountName}/${locationList[0].name}`, handle: locationList[0].title || locationList[0].name, accessToken: token.access_token, refreshToken: token.refresh_token || null,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null, scopes: ['https://www.googleapis.com/auth/business.manage'] };
  }
  const channel = await readJson('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${token.access_token}` } });
  const item = channel.items?.[0]; if (!item?.id) throw new Error('No YouTube channel was found for this Google account.');
  return { accountId: item.id, handle: item.snippet?.title || item.id, accessToken: token.access_token, refreshToken: token.refresh_token || null,
    expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null, scopes: ['youtube.upload','youtube.readonly'] };
}
