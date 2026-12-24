// Oliskey Lab API. Every business route checks the signed-in user's membership and role on the server; the browser is
// never trusted to hide anything. Every change that matters is written to the append-only history.
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import tls from 'node:tls';
import dns from 'node:dns/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { q, tx } from './db/index.js';
import { analyse } from '../shared/inspect.js';
import { validateSite } from '../shared/generate.js';
import { makeSite, makeStrategy, makeSocialCaptions } from './ai.js';
import { fetchPage, FetchError } from './fetchSafe.js';
import type { DiscoveryAnswers, FocusItem, Role, SiteContent } from '../shared/types.js';
import { completeSocialOAuth, encryptSocialToken, socialAuthorizationUrl, socialPlatformConfigured, type OAuthSocialPlatform } from './socialOAuth.js';
import { publishDueSocialTargets } from './socialPublisher.js';

const SECRET = process.env.LAB_JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'dev-only-secret-change-me');
if (!SECRET) throw new Error('LAB_JWT_SECRET must be set in production.');
const PROD = process.env.NODE_ENV === 'production';
const COOKIE = 'lab_session';
const GOOGLE_STATE_COOKIE = 'lab_google_state';
const SOCIAL_STATE_COOKIE = 'lab_social_state';
const APP_URL = (process.env.APP_URL || 'https://lab.oliskey.com').replace(/\/+$/, '');
const googleCallbackUrl = () => `${APP_URL}/api/auth/google/callback`;
const PLATFORMS = ['facebook', 'instagram', 'tiktok', 'youtube', 'linkedin', 'whatsapp', 'google'] as const;
const PERMISSIONS = ['view', 'analytics', 'content', 'publish', 'repository', 'deploy', 'domain', 'release', 'full'] as const;
const NEEDS: Record<string, string> = { view: 'public', analytics: 'analytics', content: 'cms', publish: 'hosting', repository: 'source', deploy: 'hosting', domain: 'domain', release: 'source', full: 'backend' };

interface Ctx { userId: string; name: string; email: string; orgId: string; orgName: string; role: Role }
type R = Request & { ctx: Ctx };
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
const wrap = (fn: (req: R, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req as R, res).catch(next);
const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'business';
async function uniqueSlug(table: 'organisations' | 'sites', base: string) {
  let s = slugify(base); let n = 1;
  while ((await q(`select 1 from ${table} where slug = $1`, [s])).rowCount) s = `${slugify(base)}-${++n}`;
  return s;
}
const log = (orgId: string, actor: string, action: string, target: string, detail?: string) => q('insert into audit_log (org_id, actor, action, target, detail) values ($1,$2,$3,$4,$5)', [orgId, actor, action, target, detail ?? null]);

export function createApp() {
  const app = express();
  // Trust X-Forwarded-For only behind a proxy that overwrites it (set TRUST_PROXY=1 there), or rate limits can be dodged.
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
  app.use(helmet({ contentSecurityPolicy: false, frameguard: { action: 'sameorigin' } }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // every :id in the API is a UUID; anything else is simply not found (no raw database errors)
  app.param('id', (req, _res, next, id) => (/^\/api\/(sites|products|grants|leads)\//.test(req.originalUrl) && !isUuid(String(id)) ? next(new HttpError(404, 'Not found.')) : next()));

  // requests that change data must be JSON from this site (with the same-site cookie this blocks cross-site forgery)
  app.use('/api', (req, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    let host = '';
    try { host = origin ? new URL(origin).host : ''; } catch { host = 'invalid'; }
    if (origin && host !== req.get('host')) return next(new HttpError(403, 'This request came from another website and was refused.'));
    if (req.get('content-length') !== '0' && req.body && !req.is('application/json') && req.get('content-length')) return next(new HttpError(415, 'Send JSON.'));
    next();
  });

  const authLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Wait 15 minutes and try again.' } });
  const leadLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many messages from this connection. Please try again later.' } });
  const inspectLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many inspections this hour. Try again later.' } });

  const setSession = (res: Response, userId: string, version = 0) => res.cookie(COOKIE, jwt.sign({ sub: userId, ver: version }, SECRET, { expiresIn: '30d' }), { httpOnly: true, secure: PROD, sameSite: 'lax', maxAge: 30 * 864e5, path: '/' });
  async function loadCtx(req: Request): Promise<Ctx | null> {
    const t = req.cookies?.[COOKIE]; if (!t) return null;
    let sub: string; let version = 0; try { const claims = jwt.verify(t, SECRET) as { sub: string; ver?: number }; sub = claims.sub; version = Number(claims.ver ?? 0); } catch { return null; }
    const r = await q(`select u.id, u.name, u.email, u.auth_version, m.role, o.id org_id, o.name org_name from users u join memberships m on m.user_id = u.id join organisations o on o.id = m.org_id where u.id = $1 limit 1`, [sub]);
    const x = r.rows[0]; if (!x || Number(x.auth_version ?? 0) !== version) return null;
    return { userId: x.id, name: x.name, email: x.email, role: x.role, orgId: x.org_id, orgName: x.org_name };
  }
  /** as(role): the request must come from a signed-in member with at least this role. */
  const RANK = { viewer: 0, editor: 1, admin: 2, owner: 3 } as const;
  const as = (min: Role = 'viewer') => (req: Request, _res: Response, next: NextFunction) => {
    loadCtx(req).then((ctx) => {
      if (!ctx) return next(new HttpError(401, 'Please sign in again.'));
      if (RANK[ctx.role] < RANK[min]) return next(new HttpError(403, min === 'editor' ? 'Your role cannot make changes.' : 'Only the owner or an admin can do this.'));
      (req as R).ctx = ctx; next();
    }).catch(next);
  };

  // ---------- session ----------
  app.get('/api/session', wrap(async (req, res) => {
    const c = await loadCtx(req);
    if (!c) return res.json({ session: null });
    const o = (await q('select id, name, slug, plan, created_at from organisations where id = $1', [c.orgId])).rows[0];
    res.json({ session: { user: { id: c.userId, name: c.name, email: c.email }, org: { id: o.id, name: o.name, slug: o.slug, plan: o.plan, createdAt: o.created_at }, role: c.role, demo: false } });
  }));
  const SignUp = z.object({ name: z.string().trim().min(1).max(80), business: z.string().trim().min(1).max(100), email: z.string().trim().toLowerCase().email().max(200), password: z.string().min(10).max(200) });
  app.post('/api/auth/sign-up', authLimit, wrap(async (req, res) => {
    const p = SignUp.safeParse(req.body); if (!p.success) throw new HttpError(400, 'Check your details: a name, business name, valid email and a password of at least 10 characters.');
    const { name, business, email, password } = p.data;
    if ((await q('select 1 from users where email = $1', [email])).rowCount) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
    const hash = await bcrypt.hash(password, 12); const slug = await uniqueSlug('organisations', business);
    const userId = await tx(async (c) => {
      const u = (await c.query('insert into users (email, name, password_hash) values ($1,$2,$3) returning id', [email, name, hash])).rows[0].id;
      const o = (await c.query('insert into organisations (name, slug) values ($1,$2) returning id', [business, slug])).rows[0].id;
      await c.query("insert into memberships (user_id, org_id, role) values ($1,$2,'owner')", [u, o]);
      await c.query('insert into discovery (org_id, answers) values ($1, $2)', [o, JSON.stringify({ businessName: business })]);
      for (const pf of PLATFORMS) await c.query('insert into social_accounts (org_id, platform) values ($1,$2)', [o, pf]);
      await c.query('insert into audit_log (org_id, actor, action, target) values ($1,$2,$3,$4)', [o, name, 'Created the account', business]);
      return u;
    });
    setSession(res, userId);
    const c = (await loadCtx({ cookies: { [COOKIE]: jwt.sign({ sub: userId }, SECRET) } } as unknown as Request))!;
    res.status(201).json({ user: { id: c.userId, name: c.name, email: c.email }, org: { id: c.orgId, name: c.orgName }, role: c.role, demo: false });
  }));
  app.post('/api/auth/sign-in', authLimit, wrap(async (req, res) => {
    const p = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Enter your email and password.');
    const u = (await q('select id, password_hash, auth_version from users where email = $1', [p.data.email])).rows[0];
    // same answer and similar time whether or not the email exists
    const ok = await bcrypt.compare(p.data.password, u?.password_hash || '$2a$12$abcdefghijklmnopqrstuuJ0yCCsVQh5OMcLUbYgf5Grsa6DmEC.e');
    if (!u || !ok) throw new HttpError(401, 'That email and password do not match.');
    setSession(res, u.id, Number(u.auth_version ?? 0)); const c = (await loadCtx({ cookies: { [COOKIE]: jwt.sign({ sub: u.id, ver: Number(u.auth_version ?? 0) }, SECRET) } } as unknown as Request))!;
    res.json({ user: { id: c.userId, name: c.name, email: c.email }, org: { id: c.orgId, name: c.orgName }, role: c.role, demo: false });
  }));
  async function sendGmailPasswordReset(to: string, name: string, link: string) {
  const user = process.env.SMTP_USER;
  const appPassword = (process.env.SMTP_PASS || process.env.GMAIL_SMTP_APP_PASSWORD)?.replace(/\\s/g, '');
  if (!user || !appPassword) throw new HttpError(503, 'Password reset email is temporarily unavailable. Please try again later.');

  const socket = tls.connect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
  socket.setTimeout(15000);
  socket.once('timeout', () => socket.destroy(new Error('Gmail SMTP connection timed out.')));
  let smtpBuffer = '';
  const waiters: Array<(reply: string) => void> = [];
  const flushReplies = () => {
    while (waiters.length) {
      const lines = smtpBuffer.split(/\\r?\\n/);
      const first = lines[0]?.match(/^(\\d{3})([- ])/);
      if (!first || lines.length < 2) return;
      const finalIndex = first[2] === ' ' ? 0 : lines.findIndex((line, index) => index > 0 && line.startsWith(first[1] + ' '));
      if (finalIndex < 0) return;
      const reply = lines.slice(0, finalIndex + 1).join('\\r\\n') + '\\r\\n';
      smtpBuffer = smtpBuffer.slice(reply.length);
      waiters.shift()?.(reply);
    }
  };
  socket.on('data', (chunk: Buffer) => { smtpBuffer += chunk.toString('utf8'); flushReplies(); });
  const waitReply = () => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('error', onError); reject(new Error('Gmail SMTP response timed out.')); }, 15000);
    const onError = (error: Error) => { clearTimeout(timer); reject(error); };
    socket.once('error', onError);
    waiters.push((reply) => { clearTimeout(timer); socket.off('error', onError); resolve(reply); });
    flushReplies();
  });
  const command = async (value: string, expected: number) => {
    socket.write(value + '\\r\\n');
    const reply = await waitReply();
    if (Number(reply.slice(0, 3)) !== expected) throw new Error('Gmail SMTP rejected a command: ' + reply.slice(0, 160));
    return reply;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', resolve); socket.once('error', reject);
    });
    const greeting = await waitReply();
    if (!greeting.startsWith('220')) throw new Error('Gmail SMTP greeting failed.');
    await command('EHLO lab.oliskey.com', 250);
    await command('AUTH LOGIN', 334);
    await command(Buffer.from(user).toString('base64'), 334);
    await command(Buffer.from(appPassword).toString('base64'), 235);
    await command('MAIL FROM:<' + user + '>', 250);
    await command('RCPT TO:<' + to + '>', 250);
    await command('DATA', 354);
    const safeName = name.replace(/[&<>"\\r\\n]/g, '').slice(0, 80);
    const html = '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#14213d"><h2>Reset your password</h2><p>Hello ' + safeName + ',</p><p>We received a request to reset your OLISKEY Lab password. This link expires in 30 minutes and can only be used once.</p><p><a href="' + link + '" style="display:inline-block;background:#155eef;color:#fff;padding:12px 18px;border-radius:8px;text-decoration:none">Reset password</a></p><p>If you did not request this, you can ignore this email.</p></div>';
    const message = [
      'From: OLISKEY Lab <' + user + '>',
      'To: <' + to + '>',
      'Subject: Reset your OLISKEY Lab password',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      html.replace(/\\r?\\n/g, ' '),
    ].join('\\r\\n').replace(/^\\./gm, '..');
    socket.write(message + '\\r\\n.\\r\\n');
    const sent = await waitReply();
    if (!sent.startsWith('250')) throw new Error('Gmail did not accept the password reset email.');
    await command('QUIT', 221);
  } finally {
    socket.end();
  }
}

// ---------- password recovery ----------
  app.post('/api/auth/forgot-password', authLimit, wrap(async (req, res) => {
    const p = z.object({ email: z.string().trim().toLowerCase().email().max(200) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Enter a valid email address.');
    // Check delivery configuration before looking up the email, so the response cannot reveal whether an account exists.
    if (!process.env.SMTP_USER || !(process.env.SMTP_PASS || process.env.GMAIL_SMTP_APP_PASSWORD)) throw new HttpError(503, 'Password reset email is temporarily unavailable. Please try again later.');
    const user = (await q('select id, email, name from users where email = $1', [p.data.email])).rows[0];
    // Do not reveal whether an email address has an account.
    if (!user) return res.json({ message: 'If an account exists for that email, a reset link will be sent.' });
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await q('delete from password_reset_tokens where user_id = $1', [user.id]);
    await q('insert into password_reset_tokens (user_id, token_hash, expires_at) values ($1,$2,now() + interval \'30 minutes\')', [user.id, tokenHash]);
    const link = `${APP_URL}/reset-password?token=${encodeURIComponent(token)}`;
    try {
      await sendGmailPasswordReset(user.email, user.name, link);
    } catch (error) {
      await q('delete from password_reset_tokens where token_hash = $1', [tokenHash]);
      console.error('Gmail password reset delivery failed:', error instanceof Error ? error.message : 'unknown error');
      return res.json({ message: 'If an account exists for that email, a reset link will be sent.' });
    }
    res.json({ message: 'If an account exists for that email, a reset link will be sent.' });
  }));
  app.post('/api/auth/reset-password', authLimit, wrap(async (req, res) => {
    const p = z.object({ token: z.string().min(32).max(200), password: z.string().min(10).max(200) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Use a reset link and a password of at least 10 characters.');
    const tokenHash = crypto.createHash('sha256').update(p.data.token).digest('hex');
    await tx(async (client) => {
      const found = (await client.query('select id, user_id from password_reset_tokens where token_hash = $1 and used_at is null and expires_at > now() for update', [tokenHash])).rows[0];
      if (!found) throw new HttpError(400, 'This reset link is invalid or has expired. Request a new one.');
      const passwordHash = await bcrypt.hash(p.data.password, 12);
      await client.query('update users set password_hash = $2, auth_version = auth_version + 1 where id = $1', [found.user_id, passwordHash]);
      await client.query('update password_reset_tokens set used_at = now() where id = $1', [found.id]);
      await client.query('delete from password_reset_tokens where user_id = $1 and id <> $2', [found.user_id, found.id]);
    });
    res.json({ message: 'Your password has been changed. Sign in with your new password.' });
  }));

  // ---------- Google OpenID Connect ----------
  app.get('/api/auth/google', authLimit, (_req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return res.redirect(`${APP_URL}/sign-in?error=google_not_configured`);
    const state = crypto.randomBytes(32).toString('hex');
    res.cookie(GOOGLE_STATE_COOKIE, state, { httpOnly: true, secure: PROD, sameSite: 'lax', maxAge: 10 * 60 * 1000, path: '/api/auth/google' });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: googleCallbackUrl(),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    }).toString();
    res.redirect(url.toString());
  });
  app.get('/api/auth/google/callback', wrap(async (req, res) => {
    const state = String(req.query.state || '');
    const expected = String(req.cookies?.[GOOGLE_STATE_COOKIE] || '');
    res.clearCookie(GOOGLE_STATE_COOKIE, { path: '/api/auth/google', secure: PROD, sameSite: 'lax' });
    if (!state || !expected || state.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expected))) return res.redirect(`${APP_URL}/sign-in?error=google`);
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || typeof req.query.code !== 'string') return res.redirect(`${APP_URL}/sign-in?error=google_not_configured`);
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: req.query.code,
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: googleCallbackUrl(),
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenResponse.ok) return res.redirect(`${APP_URL}/sign-in?error=google`);
    const tokenData = await tokenResponse.json() as { access_token?: string };
    if (!tokenData.access_token) return res.redirect(`${APP_URL}/sign-in?error=google`);
    const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${tokenData.access_token}` } });
    if (!profileResponse.ok) return res.redirect(`${APP_URL}/sign-in?error=google`);
    const profile = await profileResponse.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string };
    if (!profile.email || profile.email_verified !== true) return res.redirect(`${APP_URL}/sign-in?error=google`);
    const email = profile.email.trim().toLowerCase();
    let user = (await q('select id, auth_version from users where email = $1', [email])).rows[0];
    if (!user) {
      const name = String(profile.name || email.split('@')[0]).slice(0, 80);
      const business = `${name}'s business`;
      const slug = await uniqueSlug('organisations', business);
      const randomPassword = await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 12);
      user = await tx(async (client) => {
        const u = (await client.query('insert into users (email, name, password_hash) values ($1,$2,$3) returning id, auth_version', [email, name, randomPassword])).rows[0];
        const org = (await client.query('insert into organisations (name, slug) values ($1,$2) returning id', [business, slug])).rows[0];
        await client.query("insert into memberships (user_id, org_id, role) values ($1,$2,'owner')", [u.id, org.id]);
        await client.query('insert into discovery (org_id, answers) values ($1,$2)', [org.id, JSON.stringify({ businessName: business })]);
        for (const platform of PLATFORMS) await client.query('insert into social_accounts (org_id, platform) values ($1,$2)', [org.id, platform]);
        await client.query('insert into audit_log (org_id, actor, action, target) values ($1,$2,$3,$4)', [org.id, name, 'Created account with Google', business]);
        return u;
      });
    }
    setSession(res, user.id, Number(user.auth_version ?? 0));
    res.redirect(`${APP_URL}/app`);
  }));

  app.post('/api/auth/sign-out', (_req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.json({}); });

  // ---------- discovery and plan ----------
  app.get('/api/discovery', as(), wrap(async (req, res) => {
    const d = (await q('select answers, step, completed_at from discovery where org_id = $1', [req.ctx.orgId])).rows[0];
    res.json({ answers: d?.answers || {}, step: d?.step || 0, completedAt: d?.completed_at || null });
  }));
  app.put('/api/discovery', as('editor'), wrap(async (req, res) => {
    const p = z.object({ answers: z.record(z.any()), step: z.number().int().min(0).max(200) }).safeParse(req.body); if (!p.success) throw new HttpError(400, 'Those answers could not be saved.');
    if (JSON.stringify(p.data.answers).length > 20000) throw new HttpError(413, 'Those answers are too long.');
    await q('insert into discovery (org_id, answers, step, updated_at) values ($1,$2,$3,now()) on conflict (org_id) do update set answers = $2, step = $3, updated_at = now()', [req.ctx.orgId, JSON.stringify(p.data.answers), p.data.step]);
    const d = (await q('select answers, step, completed_at from discovery where org_id = $1', [req.ctx.orgId])).rows[0];
    res.json({ answers: d.answers, step: d.step, completedAt: d.completed_at });
  }));
  app.post('/api/discovery/complete', as('editor'), wrap(async (req, res) => {
    const d = (await q('select answers from discovery where org_id = $1', [req.ctx.orgId])).rows[0];
    const s = await makeStrategy(d.answers as DiscoveryAnswers);
    await q('update discovery set strategy = $2, completed_at = now() where org_id = $1', [req.ctx.orgId, JSON.stringify(s)]);
    await log(req.ctx.orgId, req.ctx.name, 'Completed Business Discovery', req.ctx.orgName);
    res.json(s);
  }));
  app.get('/api/strategy', as(), wrap(async (req, res) => res.json({ strategy: (await q('select strategy from discovery where org_id = $1', [req.ctx.orgId])).rows[0]?.strategy || null })));

  // ---------- sites ----------
  const siteRow = (s: any) => ({ id: s.id, name: s.name, slug: s.slug, status: s.status, liveVersionId: s.live_version_id, draftVersionId: s.draft_version_id, updatedAt: s.updated_at });
  const verRow = (v: any) => ({ id: v.id, siteId: v.site_id, number: v.number, note: v.note, content: v.content, createdAt: v.created_at, createdBy: v.created_by, approvedAt: v.approved_at });
  async function siteDetail(orgId: string, id: string) {
    const s = (await q('select * from sites where id = $1 and org_id = $2', [id, orgId])).rows[0]; if (!s) throw new HttpError(404, 'This website does not exist in your account.');
    const vs = (await q('select * from site_versions where site_id = $1 order by number desc', [id])).rows.map(verRow);
    return { site: siteRow(s), versions: vs, draft: vs.find((v) => v.id === s.draft_version_id)!, live: vs.find((v) => v.id === s.live_version_id) || null };
  }
  const isUuid = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
  app.get('/api/sites', as(), wrap(async (req, res) => res.json((await q('select * from sites where org_id = $1 order by updated_at desc', [req.ctx.orgId])).rows.map(siteRow))));
  app.post('/api/sites', as('editor'), wrap(async (req, res) => {
    const d = (await q('select answers, completed_at from discovery where org_id = $1', [req.ctx.orgId])).rows[0];
    if (!d?.completed_at) throw new HttpError(400, 'Finish Business Discovery first.');
    const content = await makeSite(d.answers);
    const slug = await uniqueSlug('sites', content.brand.name);
    const site = await tx(async (c) => {
      const s = (await c.query('insert into sites (org_id, name, slug) values ($1,$2,$3) returning *', [req.ctx.orgId, content.brand.name, slug])).rows[0];
      const v = (await c.query("insert into site_versions (site_id, number, note, content, created_by) values ($1, 1, 'First version, made from Discovery', $2, 'Oliskey Lab') returning id", [s.id, JSON.stringify(content)])).rows[0];
      return (await c.query('update sites set draft_version_id = $2 where id = $1 returning *', [s.id, v.id])).rows[0];
    });
    await log(req.ctx.orgId, 'Oliskey Lab', 'Generated website from Discovery', site.name);
    res.status(201).json(siteRow(site));
  }));
  app.get('/api/sites/:id', as(), wrap(async (req, res) => { if (!isUuid(req.params.id)) throw new HttpError(404, 'Not found.'); res.json(await siteDetail(req.ctx.orgId, req.params.id)); }));
  app.put('/api/sites/:id/draft', as('editor'), wrap(async (req, res) => {
    const content = req.body?.content as SiteContent; const note = String(req.body?.note || '').slice(0, 200);
    if (!content || JSON.stringify(content).length > 300000) throw new HttpError(400, 'That website content could not be saved.');
    const errs = validateSite(content); if (errs.length) throw new HttpError(400, errs[0]);
    const d = await siteDetail(req.ctx.orgId, req.params.id);
    const n = Math.max(...d.versions.map((v) => v.number)) + 1;
    await tx(async (c) => {
      const v = (await c.query('insert into site_versions (site_id, number, note, content, created_by) values ($1,$2,$3,$4,$5) returning id', [d.site.id, n, note || `Edit ${n}`, JSON.stringify(content), req.ctx.name])).rows[0];
      await c.query("update sites set draft_version_id = $2, status = 'draft', name = $3, updated_at = now() where id = $1", [d.site.id, v.id, content.brand.name.slice(0, 100)]);
    });
    await log(req.ctx.orgId, req.ctx.name, `Saved version ${n}`, d.site.name, note || undefined);
    res.json(await siteDetail(req.ctx.orgId, d.site.id));
  }));
  app.post('/api/sites/:id/request-approval', as('editor'), wrap(async (req, res) => {
    const d = await siteDetail(req.ctx.orgId, req.params.id);
    await q("update sites set status = 'awaiting_approval' where id = $1", [d.site.id]); await log(req.ctx.orgId, req.ctx.name, 'Asked for approval', d.site.name);
    res.json(await siteDetail(req.ctx.orgId, d.site.id));
  }));
  app.post('/api/sites/:id/publish', as('admin'), wrap(async (req, res) => {
    const d = await siteDetail(req.ctx.orgId, req.params.id);
    await tx(async (c) => {
      await c.query('update site_versions set approved_at = now() where id = $1', [d.draft.id]);
      await c.query("update sites set live_version_id = $2, status = 'published', updated_at = now() where id = $1", [d.site.id, d.draft.id]);
      const exists = (await c.query('select 1 from products where site_id = $1', [d.site.id])).rowCount;
      if (!exists) await c.query("insert into products (org_id, type, name, url, origin, levels, site_id, domain_verified_at) values ($1,'website',$2,$3,'built','{public,domain,cms,hosting}',$4, now())", [req.ctx.orgId, `${d.site.name} website`, `${process.env.PUBLIC_HOST || 'lab.oliskey.com'}/s/${d.site.slug}`, d.site.id]);
    });
    await log(req.ctx.orgId, req.ctx.name, `Approved and published version ${d.draft.number}`, d.site.name);
    res.json(await siteDetail(req.ctx.orgId, d.site.id));
  }));
  app.post('/api/sites/:id/restore', as('editor'), wrap(async (req, res) => {
    const d = await siteDetail(req.ctx.orgId, req.params.id); const v = d.versions.find((x) => x.id === req.body?.versionId); if (!v) throw new HttpError(404, 'That version no longer exists.');
    const n = Math.max(...d.versions.map((x) => x.number)) + 1;
    await tx(async (c) => {
      const nv = (await c.query('insert into site_versions (site_id, number, note, content, created_by) values ($1,$2,$3,$4,$5) returning id', [d.site.id, n, `Restored version ${v.number}`, JSON.stringify(v.content), req.ctx.name])).rows[0];
      await c.query("update sites set draft_version_id = $2, status = 'draft', updated_at = now() where id = $1", [d.site.id, nv.id]);
    });
    await log(req.ctx.orgId, req.ctx.name, `Restored version ${v.number}`, d.site.name);
    res.json(await siteDetail(req.ctx.orgId, d.site.id));
  }));

  // ---------- public sites and their enquiry forms ----------
  app.get('/api/public/sites/:slug', wrap(async (req, res) => {
    const r = (await q('select v.content from sites s join site_versions v on v.id = s.live_version_id where s.slug = $1', [req.params.slug])).rows[0];
    if (!r) throw new HttpError(404, 'Not published.');
    res.set('cache-control', 'public, max-age=60').json(r.content);
  }));
  const LeadIn = z.object({ name: z.string().trim().min(1).max(100), email: z.string().trim().max(200).default(''), phone: z.string().trim().max(40).default(''), message: z.string().trim().min(1).max(2000) });
  app.post('/api/public/sites/:key/leads', leadLimit, wrap(async (req, res) => {
    const p = LeadIn.safeParse(req.body); if (!p.success || (!p.data.email && !p.data.phone)) throw new HttpError(400, 'Please add your name, a phone number or email, and your message.');
    const byId = req.query.by === 'id';
    let site: any;
    if (byId) {   // a test message from the Studio preview: only members of that business
      const ctx = await loadCtx(req); if (!ctx || !isUuid(req.params.key)) throw new HttpError(401, 'Please sign in again.');
      site = (await q('select id, org_id, name from sites where id = $1 and org_id = $2', [req.params.key, ctx.orgId])).rows[0];
    } else site = (await q('select id, org_id, name from sites where slug = $1 and live_version_id is not null', [req.params.key])).rows[0];
    if (!site) throw new HttpError(404, 'This website is not accepting messages.');
    const source = byId ? 'Website form (preview test)' : 'Website form';
    await q('insert into leads (org_id, site_id, name, email, phone, message, source) values ($1,$2,$3,$4,$5,$6,$7)', [site.org_id, site.id, p.data.name, p.data.email, p.data.phone, p.data.message, source]);
    await log(site.org_id, source, 'New lead', p.data.name);
    res.status(201).json({});
  }));

  // ---------- products: connect, inspect, verify domain ----------
  const prodRow = (p: any) => ({ id: p.id, type: p.type, name: p.name, url: p.url, origin: p.origin, levels: p.levels, domainToken: p.domain_token, domainVerifiedAt: p.domain_verified_at, health: p.health_score === null ? null : { score: p.health_score, checkedAt: p.health_checked_at } });
  const getProd = async (orgId: string, id: string) => { if (!isUuid(id)) throw new HttpError(404, 'Not found.'); const p = (await q('select * from products where id = $1 and org_id = $2', [id, orgId])).rows[0]; if (!p) throw new HttpError(404, 'This product is not connected to your account.'); return p; };
  app.get('/api/products', as(), wrap(async (req, res) => res.json((await q('select * from products where org_id = $1 order by created_at', [req.ctx.orgId])).rows.map(prodRow))));
  app.post('/api/products', as('admin'), wrap(async (req, res) => {
    const p = z.object({ type: z.enum(['website', 'pwa', 'android', 'ios']), name: z.string().trim().max(100).default(''), url: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Enter a website address such as mybusiness.com.');
    const url = p.data.url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}(\/[^\s]*)?$/i.test(url)) throw new HttpError(400, 'Enter a website address such as mybusiness.com.');
    const r = (await q("insert into products (org_id, type, name, url, origin) values ($1,$2,$3,$4,'connected') returning *", [req.ctx.orgId, p.data.type, p.data.name || url, url])).rows[0];
    await log(req.ctx.orgId, req.ctx.name, 'Connected for public inspection', r.name);
    res.status(201).json(prodRow(r));
  }));
  app.post('/api/products/:id/inspect', inspectLimit, as('editor'), wrap(async (req, res) => {
    const p = await getProd(req.ctx.orgId, req.params.id);
    let report;
    try { const page = await fetchPage(p.url); report = analyse(page.html, { url: `https://${p.url}`, ...page }); }
    catch (e) { throw new HttpError(422, e instanceof FetchError ? e.message : 'The website could not be read. Check the address and try again.'); }
    await q('update products set health_score = $2, health_checked_at = now(), last_report = $3 where id = $1', [p.id, report.score, JSON.stringify(report)]);
    await log(req.ctx.orgId, 'Oliskey Lab', 'Inspected website', p.name, `Score ${report.score}`);
    res.json(report);
  }));
  app.get('/api/products/:id/inspection', as(), wrap(async (req, res) => res.json({ report: (await getProd(req.ctx.orgId, req.params.id)).last_report || null })));
  app.post('/api/products/:id/domain/start', as('admin'), wrap(async (req, res) => {
    const p = await getProd(req.ctx.orgId, req.params.id);
    const token = p.domain_token || `oliskey-verify=${crypto.randomBytes(16).toString('hex')}`;
    res.json(prodRow((await q('update products set domain_token = $2 where id = $1 returning *', [p.id, token])).rows[0]));
  }));
  app.post('/api/products/:id/domain/check', as('admin'), wrap(async (req, res) => {
    const p = await getProd(req.ctx.orgId, req.params.id); if (!p.domain_token) throw new HttpError(400, 'Start verification first.');
    const host = p.url.split('/')[0];
    const records = await dns.resolveTxt(`_oliskey.${host}`).catch(() => [] as string[][]);
    const found = records.some((r) => r.join('') === p.domain_token);
    if (found) {
      const r = (await q("update products set domain_verified_at = now(), levels = (select array(select distinct unnest(levels || '{domain}'))) where id = $1 returning *", [p.id])).rows[0];
      await log(req.ctx.orgId, 'Oliskey Lab', 'Verified domain ownership', p.name);
      return res.json({ product: prodRow(r), found: true, message: 'Ownership confirmed.' });
    }
    res.json({ product: prodRow(p), found: false, message: 'The record was not found yet. DNS changes can take up to an hour — try again later.' });
  }));
  app.delete('/api/products/:id', as('admin'), wrap(async (req, res) => {
    const p = await getProd(req.ctx.orgId, req.params.id);
    await tx(async (c) => { await c.query('update grants set revoked_at = now() where product_id = $1 and revoked_at is null', [p.id]); await c.query('delete from products where id = $1', [p.id]); });
    await log(req.ctx.orgId, req.ctx.name, 'Disconnected and revoked all access', p.name);
    res.json({});
  }));

  // ---------- permissions ----------
  const grantRow = (g: any) => ({ id: g.id, productId: g.product_id, permission: g.permission, grantedBy: g.granted_by, grantedAt: g.granted_at, revokedAt: g.revoked_at });
  app.get('/api/grants', as(), wrap(async (req, res) => res.json((await q('select * from grants where org_id = $1 order by granted_at', [req.ctx.orgId])).rows.map(grantRow))));
  app.post('/api/grants', as('owner'), wrap(async (req, res) => {
    const p = z.object({ productId: z.string(), permission: z.enum(PERMISSIONS) }).safeParse(req.body); if (!p.success) throw new HttpError(400, 'Choose a permission.');
    const prod = await getProd(req.ctx.orgId, p.data.productId);
    if (!prod.levels.includes(NEEDS[p.data.permission])) throw new HttpError(400, 'Connect the matching access first.');
    if ((await q('select 1 from grants where product_id = $1 and permission = $2 and revoked_at is null', [prod.id, p.data.permission])).rowCount) throw new HttpError(409, 'Already granted.');
    const g = (await q('insert into grants (org_id, product_id, permission, granted_by) values ($1,$2,$3,$4) returning *', [req.ctx.orgId, prod.id, p.data.permission, req.ctx.name])).rows[0];
    await log(req.ctx.orgId, req.ctx.name, `Granted ${p.data.permission} access`, prod.name);
    res.status(201).json(grantRow(g));
  }));
  app.delete('/api/grants/:id', as('owner'), wrap(async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Not found.');
    const g = (await q('update grants set revoked_at = now() where id = $1 and org_id = $2 and revoked_at is null returning *', [req.params.id, req.ctx.orgId])).rows[0];
    if (!g) throw new HttpError(404, 'That access was not found or is already revoked.');
    const prod = (await q('select name from products where id = $1', [g.product_id])).rows[0]; await log(req.ctx.orgId, req.ctx.name, `Revoked ${g.permission} access`, prod?.name || 'Product');
    res.json({});
  }));

  // ---------- customers ----------
  const leadRow = (l: any) => ({ id: l.id, name: l.name, email: l.email, phone: l.phone, message: l.message, source: l.source, status: l.status, createdAt: l.created_at });
  app.get('/api/leads', as(), wrap(async (req, res) => res.json((await q('select * from leads where org_id = $1 order by created_at desc limit 500', [req.ctx.orgId])).rows.map(leadRow))));
  app.patch('/api/leads/:id', as('editor'), wrap(async (req, res) => {
    const p = z.object({ status: z.enum(['new', 'contacted', 'won', 'lost']) }).safeParse(req.body); if (!p.success || !isUuid(req.params.id)) throw new HttpError(400, 'Choose a status.');
    const l = (await q('update leads set status = $3 where id = $1 and org_id = $2 returning *', [req.params.id, req.ctx.orgId, p.data.status])).rows[0]; if (!l) throw new HttpError(404, 'Not found.');
    await log(req.ctx.orgId, req.ctx.name, `Marked lead as ${p.data.status}`, l.name);
    res.json(leadRow(l));
  }));

  // ---------- social content planner ----------
  const postRow = (p: any) => ({
    id: p.id, title: p.title, caption: p.caption, media: p.media || [], timezone: p.timezone, status: p.status,
    approvedAt: p.approved_at, createdAt: p.created_at, updatedAt: p.updated_at,
    targets: (p.targets || []).filter((t: any) => t.id).map((t: any) => ({
      id: t.id, platform: t.platform, accountPlatformId: t.account_platform_id, caption: t.caption,
      hashtags: t.hashtags || [], scheduledAt: t.scheduled_at, publishedAt: t.published_at,
      providerPostId: t.provider_post_id, status: t.status, attempts: t.attempts, lastError: t.last_error,
    })),
  });
  async function loadPost(orgId: string, postId: string) {
    const result = await q(`select p.*,
      coalesce(json_agg(json_build_object('id',t.id,'platform',t.platform,'account_platform_id',t.account_platform_id,
        'caption',t.caption,'hashtags',t.hashtags,'scheduled_at',t.scheduled_at,'published_at',t.published_at,
        'provider_post_id',t.provider_post_id,'status',t.status,'attempts',t.attempts,'last_error',t.last_error))
        filter (where t.id is not null), '[]'::json) as targets
      from social_posts p left join post_targets t on t.post_id = p.id and t.org_id = p.org_id
      where p.org_id = $1 and p.id = $2 group by p.id`, [orgId, postId]);
    return result.rows[0] ? postRow(result.rows[0]) : null;
  }
  app.get('/api/posts', as(), wrap(async (req, res) => {
    const rows = await q(`select p.*,
      coalesce(json_agg(json_build_object('id',t.id,'platform',t.platform,'account_platform_id',t.account_platform_id,
        'caption',t.caption,'hashtags',t.hashtags,'scheduled_at',t.scheduled_at,'published_at',t.published_at,
        'provider_post_id',t.provider_post_id,'status',t.status,'attempts',t.attempts,'last_error',t.last_error))
        filter (where t.id is not null), '[]'::json) as targets
      from social_posts p left join post_targets t on t.post_id = p.id and t.org_id = p.org_id
      where p.org_id = $1 group by p.id order by p.created_at desc limit 100`, [req.ctx.orgId]);
    res.json(rows.rows.map(postRow));
  }));
  app.post('/api/posts', as('editor'), wrap(async (req, res) => {
    const p = z.object({
      title: z.string().trim().max(120).default(''), caption: z.string().trim().max(2200).default(''),
      media: z.array(z.object({ url: z.string().url().max(2000), type: z.enum(['image','video']) })).max(10).default([]),
      timezone: z.string().trim().min(1).max(80).default('Africa/Lagos'),
    }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Check the post details and try again.');
    const row = (await q(`insert into social_posts (org_id,created_by,title,caption,media,timezone)
      values ($1,$2,$3,$4,$5::jsonb,$6) returning id`,
      [req.ctx.orgId, req.ctx.userId, p.data.title, p.data.caption, JSON.stringify(p.data.media), p.data.timezone])).rows[0];
    await log(req.ctx.orgId, req.ctx.name, 'Created a social post draft', p.data.title || 'Untitled post');
    res.status(201).json(await loadPost(req.ctx.orgId, row.id));
  }));
  app.post('/api/media/upload-url', as('editor'), wrap(async (req, res) => {
    const p = z.object({
      name: z.string().trim().min(1).max(180),
      type: z.enum(['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/quicktime','video/webm']),
      size: z.number().int().positive().max(150 * 1024 * 1024),
    }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Choose a JPG, PNG, WebP, GIF, MP4, MOV or WebM file up to 150 MB.');
    const baseUrl = (process.env.SUPABASE_URL || '').replace(/\\/+$/, '');
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
    if (!baseUrl || !key) throw new HttpError(503, 'Media uploads are not configured yet. Please contact the Oliskey Lab administrator.');
    const ext = p.data.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
    const objectPath = `${req.ctx.orgId}/${crypto.randomUUID()}.${ext}`;
    const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(`${baseUrl}/storage/v1/object/upload/sign/social-media/${encodedPath}`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'x-upsert': 'false', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.token) {
      console.error('Supabase media upload URL failed:', response.status, data.message || data.error || '');
      throw new HttpError(response.status === 413 ? 413 : 503, 'Could not prepare your media upload. Please try again.');
    }
    const token = String(data.token);
    const uploadUrl = `${baseUrl}/storage/v1/object/upload/sign/social-media/${encodedPath}?token=${encodeURIComponent(token)}`;
    const publicUrl = `${baseUrl}/storage/v1/object/public/social-media/${encodedPath}`;
    res.json({ path: objectPath, token, uploadUrl, publicUrl, type: p.data.type.startsWith('image/') ? 'image' : 'video' });
  }));
  app.post('/api/posts/captions', as('editor'), wrap(async (req, res) => {
    const p = z.object({ caption: z.string().trim().min(5).max(1800), platforms: z.array(z.enum(PLATFORMS)).min(1).max(7) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Add a draft caption and choose at least one platform.');
    try { res.json(await makeSocialCaptions({ business: req.ctx.orgName, caption: p.data.caption, platforms: p.data.platforms })); }
    catch (e) { throw new HttpError(503, (e as Error).message || 'AI captions are not available right now.'); }
  }));
  app.post('/api/posts/batch-schedule', as('editor'), wrap(async (req, res) => {
    const Target = z.object({
      platform: z.enum(['facebook','instagram','youtube','linkedin','google']),
      caption: z.string().trim().max(2200),
      hashtags: z.array(z.string().regex(/^#[\\p{L}\\p{N}_]+$/u)).max(12).default([]),
    });
    const p = z.object({ items: z.array(z.object({
      title: z.string().trim().max(120).default(''),
      caption: z.string().trim().min(1).max(2200),
      media: z.array(z.object({ url: z.string().url().max(2000), type: z.enum(['image','video']) })).max(10).default([]),
      timezone: z.string().trim().min(1).max(80).default('Africa/Lagos'),
      scheduledAt: z.string().datetime({ offset: true }),
      targets: z.array(Target).min(1).max(5),
    })).min(1).max(30) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Check each queued post and its publishing time.');
    const totalTargets = p.data.items.reduce((sum, item) => sum + item.targets.length, 0);
    if (totalTargets > 150) throw new HttpError(400, 'This queue is too large. Schedule up to 30 posts and 150 platform destinations at a time.');
    const now = Date.now();
    for (const item of p.data.items) {
      if (new Date(item.scheduledAt).getTime() < now + 60_000) throw new HttpError(400, 'Every queued post must be scheduled at least one minute from now.');
      const platforms = item.targets.map((t) => t.platform);
      if (new Set(platforms).size !== platforms.length) throw new HttpError(400, 'A post can only target each connected platform once.');
    }
    const connectedRows = (await q('select platform from social_accounts where org_id=$1 and status=$2 and encrypted_access_token is not null', [req.ctx.orgId, 'connected'])).rows;
    const connectedPlatforms = new Set(connectedRows.map((row: any) => row.platform));
    for (const item of p.data.items) for (const target of item.targets) {
      if (!connectedPlatforms.has(target.platform)) throw new HttpError(409, `${target.platform} is not connected with a real account. Connect it before scheduling this queue.`);
    }
    const ids = await tx(async (client) => {
      const created: string[] = [];
      for (const item of p.data.items) {
        const postId = (await client.query(`insert into social_posts (org_id,created_by,title,caption,media,timezone,status,approved_at)
          values ($1,$2,$3,$4,$5::jsonb,$6,'scheduled',now()) returning id`,
          [req.ctx.orgId, req.ctx.userId, item.title, item.caption, JSON.stringify(item.media), item.timezone])).rows[0].id;
        for (const target of item.targets) {
          await client.query(`insert into post_targets (org_id,post_id,platform,caption,hashtags,scheduled_at)
            values ($1,$2,$3,$4,$5,$6)`,
            [req.ctx.orgId, postId, target.platform, target.caption || item.caption, target.hashtags, item.scheduledAt]);
        }
        created.push(postId);
      }
      return created;
    });
    await log(req.ctx.orgId, req.ctx.name, 'Scheduled a batch of social posts', `${ids.length} posts / ${totalTargets} platform destinations`);
    res.status(201).json(await Promise.all(ids.map((id) => loadPost(req.ctx.orgId, id))));
  }));
  app.post('/api/posts/:id/schedule', as('editor'), wrap(async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Not found.');
    const p = z.object({ targets: z.array(z.object({
      platform: z.enum(PLATFORMS), scheduledAt: z.string().datetime({ offset: true }),
      caption: z.string().trim().max(2200), hashtags: z.array(z.string().regex(/^#[\\p{L}\\p{N}_]+$/u)).max(12).default([]),
    })).min(1).max(200) }).safeParse(req.body);
    if (!p.success) throw new HttpError(400, 'Choose a platform and a valid future posting time for every post.');
    const post = (await q('select id,status from social_posts where id=$1 and org_id=$2', [req.params.id, req.ctx.orgId])).rows[0];
    if (!post) throw new HttpError(404, 'Post not found.');
    if (!['draft','failed','scheduled'].includes(post.status)) throw new HttpError(409, 'This post can no longer be scheduled.');
    const uniqueSlots = new Set(p.data.targets.map((t) => `${t.platform}|${new Date(t.scheduledAt).toISOString()}`));
    if (uniqueSlots.size !== p.data.targets.length) throw new HttpError(400, 'The same account cannot receive the same post twice at the same time.');
    for (const target of p.data.targets) {
      if (new Date(target.scheduledAt).getTime() < Date.now() + 60_000) throw new HttpError(400, 'Choose a posting time at least one minute from now.');
      const account = (await q('select status, encrypted_access_token from social_accounts where org_id=$1 and platform=$2', [req.ctx.orgId, target.platform])).rows[0];
      if (!account || account.status !== 'connected' || !account.encrypted_access_token) throw new HttpError(409, `${target.platform} is not connected with a real account yet. Connect it before scheduling posts.`);
    }
    await tx(async (client) => {
      await client.query("delete from post_targets where org_id=$1 and post_id=$2 and status in ('scheduled','failed','needs_attention')", [req.ctx.orgId, req.params.id]);
      for (const target of p.data.targets) await client.query(`insert into post_targets (org_id,post_id,platform,caption,hashtags,scheduled_at)
        values ($1,$2,$3,$4,$5,$6)`, [req.ctx.orgId, req.params.id, target.platform, target.caption, target.hashtags, target.scheduledAt]);
      await client.query("update social_posts set status='scheduled', approved_at=now() where id=$1 and org_id=$2", [req.params.id, req.ctx.orgId]);
    });
    await log(req.ctx.orgId, req.ctx.name, 'Scheduled a social post', req.params.id);
    res.json(await loadPost(req.ctx.orgId, req.params.id));
  }));
  app.post('/api/posts/:id/cancel', as('editor'), wrap(async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Not found.');
    const row = (await q("update social_posts set status='cancelled' where id=$1 and org_id=$2 and status in ('draft','scheduled','failed') returning id", [req.params.id, req.ctx.orgId])).rows[0];
    if (!row) throw new HttpError(404, 'Post not found or it can no longer be cancelled.');
    await q("update post_targets set status='cancelled' where post_id=$1 and org_id=$2 and status='scheduled'", [req.params.id, req.ctx.orgId]);
    await log(req.ctx.orgId, req.ctx.name, 'Cancelled a scheduled social post', req.params.id);
    res.json(await loadPost(req.ctx.orgId, req.params.id));
  }));

  // ---------- real social account connections ----------
  const OAUTH_PLATFORMS = ['facebook','instagram','tiktok','youtube','linkedin','google'] as const;
  const isOAuthPlatform = (value: string): value is OAuthSocialPlatform => (OAUTH_PLATFORMS as readonly string[]).includes(value);
  app.get('/api/social', as(), wrap(async (req, res) => {
    const rows = (await q('select platform, status, handle, platform_account_id, connected_at, token_expires_at, granted_scopes from social_accounts where org_id = $1 order by platform', [req.ctx.orgId])).rows;
    res.json(PLATFORMS.map((platform) => rows.find((row) => row.platform === platform) || { platform, status: 'not_connected', handle: null, platform_account_id: null, connected_at: null, token_expires_at: null, granted_scopes: [] }));
  }));
  app.get('/api/social/:platform/connect', as('admin'), (req, res) => {
    const platform = req.params.platform;
    if (!isOAuthPlatform(platform)) return res.redirect(`${APP_URL}/app/social?error=unsupported&platform=${encodeURIComponent(platform)}`);
    if (!socialPlatformConfigured(platform)) return res.redirect(`${APP_URL}/app/social?error=not_configured&platform=${platform}`);
    try {
      const ctx = (req as R).ctx;
      const nonce = crypto.randomBytes(32).toString('hex');
      const state = jwt.sign({ sub: ctx.userId, org: ctx.orgId, platform, nonce }, SECRET, { expiresIn: '10m' });
      res.cookie(SOCIAL_STATE_COOKIE, nonce, { httpOnly: true, secure: PROD, sameSite: 'lax', maxAge: 10 * 60 * 1000, path: '/api/social' });
      const redirectUri = `${APP_URL}/api/social/${platform}/callback`;
      res.redirect(socialAuthorizationUrl(platform, state, redirectUri));
    } catch (error) {
      res.redirect(`${APP_URL}/app/social?error=connect_failed&platform=${platform}`);
    }
  });
  app.get('/api/social/:platform/callback', wrap(async (req, res) => {
    const platform = req.params.platform;
    const finish = (status: string) => res.redirect(`${APP_URL}/app/social?${new URLSearchParams({ social: status, platform })}`);
    const state = String(req.query.state || '');
    const nonce = String(req.cookies?.[SOCIAL_STATE_COOKIE] || '');
    res.clearCookie(SOCIAL_STATE_COOKIE, { path: '/api/social', secure: PROD, sameSite: 'lax' });
    if (!isOAuthPlatform(platform) || !state || !nonce || typeof req.query.code !== 'string') return finish('failed');
    let claims: any;
    try { claims = jwt.verify(state, SECRET); } catch { return finish('failed'); }
    if (claims.platform !== platform || claims.nonce !== nonce || !claims.sub || !claims.org) return finish('failed');
    try {
      const redirectUri = `${APP_URL}/api/social/${platform}/callback`;
      const result = await completeSocialOAuth(platform, req.query.code, redirectUri);
      const encryptedAccess = encryptSocialToken(result.accessToken);
      const encryptedRefresh = result.refreshToken ? encryptSocialToken(result.refreshToken) : null;
      await q(`insert into social_accounts (org_id, platform, status, handle, platform_account_id, encrypted_access_token, encrypted_refresh_token, token_expires_at, granted_scopes, connected_at, disconnected_at)
        values ($1,$2,'connected',$3,$4,$5,$6,$7,$8,now(),null)
        on conflict (org_id, platform) do update set status='connected', handle=$3, platform_account_id=$4, encrypted_access_token=$5,
        encrypted_refresh_token=$6, token_expires_at=$7, granted_scopes=$8, connected_at=now(), disconnected_at=null`,
        [claims.org, platform, result.handle, result.accountId, encryptedAccess, encryptedRefresh, result.expiresAt, result.scopes]);
      await q('insert into audit_log (org_id, actor, action, target) values ($1,$2,$3,$4)', [claims.org, 'Oliskey Lab', 'Connected social account', `${platform}: ${result.handle}`]);
      return finish('connected');
    } catch (error) {
      console.error('Social OAuth failed:', platform, error instanceof Error ? error.message : 'unknown error');
      return finish('failed');
    }
  }));
  app.post('/api/social/:platform/disconnect', as('admin'), wrap(async (req, res) => {
    const platform = req.params.platform;
    if (!(PLATFORMS as readonly string[]).includes(platform)) throw new HttpError(404, 'Unknown platform.');
    await q(`update social_accounts set status='not_connected', handle=null, platform_account_id=null, encrypted_access_token=null,
      encrypted_refresh_token=null, token_expires_at=null, granted_scopes='{}', disconnected_at=now()
      where org_id=$1 and platform=$2`, [req.ctx.orgId, platform]);
    await q(`update post_targets set status='needs_attention', last_error='This social account was disconnected.' 
      where org_id=$1 and platform=$2 and status='scheduled'`, [req.ctx.orgId, platform]);
    await log(req.ctx.orgId, req.ctx.name, 'Disconnected social account', platform);
    res.json({});
  }));

  // ---------- home ----------
  app.get('/api/audit', as(), wrap(async (req, res) => res.json((await q('select id::text, at, actor, action, target, detail from audit_log where org_id = $1 order by at desc limit 200', [req.ctx.orgId])).rows)));
  app.get('/api/metrics', as(), wrap(async (req, res) => {
    const o = req.ctx.orgId;
    const c = (await q(`select count(*) filter (where created_at > now() - interval '30 days') a, count(*) filter (where created_at between now() - interval '60 days' and now() - interval '30 days') b, count(*) total,
      count(*) filter (where status = 'won') won from leads where org_id = $1`, [o])).rows[0];
    const weeks = (await q(`select coalesce(count(l.id), 0)::int n from generate_series(7, 0, -1) w left join leads l on l.org_id = $1 and l.created_at >= date_trunc('week', now()) - (w || ' weeks')::interval and l.created_at < date_trunc('week', now()) - ((w - 1) || ' weeks')::interval group by w order by w desc`, [o])).rows.map((r) => r.n);
    const h = (await q('select health_score from products where org_id = $1 and health_score is not null order by health_checked_at desc limit 1', [o])).rows[0];
    const delta = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 100) : null);
    res.json({ health: h?.health_score ?? null, healthDelta: null, customers: +c.won, customersDelta: null, leads: +c.total, leadsDelta: delta(+c.a, +c.b), orders: null, ordersDelta: null, revenue: null, revenueDelta: null, trend: weeks });
  }));
  async function focusFor(orgId: string): Promise<FocusItem[]> {
    const [d, o, n] = await Promise.all([q('select strategy, completed_at from discovery where org_id = $1', [orgId]), q('select focus_done from organisations where id = $1', [orgId]), q("select count(*)::int n from leads where org_id = $1 and status = 'new'", [orgId])]);
    const done = new Set<string>(o.rows[0]?.focus_done || []);
    const items: Omit<FocusItem, 'done'>[] = [];
    if (!d.rows[0]?.completed_at) items.push({ id: 'discovery', title: 'Finish Business Discovery', to: '/app/discovery' });
    if (n.rows[0].n) items.push({ id: 'leads', title: `Reply to ${n.rows[0].n} new ${n.rows[0].n === 1 ? 'enquiry' : 'enquiries'}`, to: '/app/customers' });
    for (const [i, p] of ((d.rows[0]?.strategy?.priorities || []) as { title: string }[]).entries()) items.push({ id: `p${i}`, title: p.title, to: /website|online|found/i.test(p.title) ? '/app/studio' : /social/i.test(p.title) ? '/app/social' : /enquir/i.test(p.title) ? '/app/customers' : '/app/build' });
    return items.slice(0, 5).map((x) => ({ ...x, done: done.has(x.id) }));
  }
  app.get('/api/focus', as(), wrap(async (req, res) => res.json(await focusFor(req.ctx.orgId))));
  app.put('/api/focus/:id', as('editor'), wrap(async (req, res) => {
    const id = String(req.params.id).slice(0, 40); const done = !!req.body?.done;
    if (!(await focusFor(req.ctx.orgId)).some((x) => x.id === id)) throw new HttpError(404, 'That focus item was not found.');
    await q(done ? 'update organisations set focus_done = array(select distinct unnest(focus_done || array[$2::text])) where id = $1' : 'update organisations set focus_done = array_remove(focus_done, $2) where id = $1', [req.ctx.orgId, id]);
    if (done) await log(req.ctx.orgId, req.ctx.name, 'Completed a weekly focus', id);
    res.json(await focusFor(req.ctx.orgId));
  }));
  app.post('/api/automations/:id/request', as('editor'), wrap(async (req, res) => {
    const title = String(req.body?.title || req.params.id).slice(0, 120);
    await log(req.ctx.orgId, req.ctx.name, 'Asked Oliskey to set up an automation', title);
    res.json({});
  }));
  app.get('/api/internal/social-publish', wrap(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret || req.get('authorization') !== `Bearer ${secret}`) throw new HttpError(401, 'Not authorised.');
    const result = await publishDueSocialTargets(3);
    res.json({ ok: true, ...result });
  }));
  app.get('/api/health', wrap(async (_req, res) => { await q('select 1'); res.json({ ok: true, database: 'connected' }); }));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found.')));

  // ---------- the web app (built) ----------
  const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: (res, f) => { if (f.includes(`${path.sep}assets${path.sep}`)) res.setHeader('cache-control', 'public, max-age=31536000, immutable'); } }));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html'), (e) => { if (e) res.status(404).send('Build the web app first: npm run build'); }));

  // errors: a plain sentence for people, never internals
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => { // eslint-disable-line @typescript-eslint/no-unused-vars
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if ((err as { type?: string })?.type === 'entity.parse.failed') return res.status(400).json({ error: 'That request could not be read.' });
    console.error('Unexpected error:', (err as Error)?.message);
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  });
  return app;
}
