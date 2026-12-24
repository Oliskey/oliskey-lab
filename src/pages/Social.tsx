import { useEffect, useState } from 'react';
import { Check, Link2Off, ShieldCheck } from 'lucide-react';
import { useApp } from '../app/context';
import { ActionButton, Badge, ErrorState, LoadingBlock, PageHeader, useLoad, useToast } from '../components/ui';
import { PLATFORMS } from './Grow';
import { BrandTile } from '../components/icons';
import type { SocialAccount, SocialPlatform } from '../../shared/types';

const OAUTH_PLATFORMS: SocialPlatform[] = ['facebook','instagram','tiktok','youtube','linkedin','google'];
const NOTES: Partial<Record<SocialPlatform,string>> = {
  facebook: 'Connect a Facebook Page you manage. Personal profile publishing is not supported.',
  instagram: 'Connect an Instagram professional account linked to a Facebook Page.',
  tiktok: 'Connect your TikTok account. Automatic direct posting stays off until TikTok approves OLISKEY and the creator privacy settings are shown and approved for each post.',
  youtube: 'Connect your YouTube channel. Video uploads need a supported video file and Google API approval.',
  linkedin: 'Connect your LinkedIn member profile. Text posts are supported now; company Page posting needs extra LinkedIn permission.',
  whatsapp: 'WhatsApp Business is for customer messages, not public feed posts. It will be handled as a messaging connection.',
  google: 'Connect your Google Business Profile location to publish business updates on Google Search and Maps. Google must approve the API project access.',
};

export default function Social() {
  const { api } = useApp();
  const toast = useToast();
  const { data, error, loading, reload, set } = useLoad(() => api.social(), [api]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('social');
    const platform = params.get('platform') || '';
    const err = params.get('error');
    if (status === 'connected') toast(`${platform} account connected successfully.`);
    else if (status === 'failed') toast(`Could not connect ${platform}. Check the platform app settings and try again.`, 'bad');
    else if (err === 'not_configured') toast(`${platform} connection is not configured yet. OLISKEY needs the platform developer keys first.`, 'bad');
    else if (err === 'unsupported') toast(`${platform} is not available for automatic feed publishing.`, 'bad');
    else if (err) toast(`Could not start the ${platform} connection.`, 'bad');
    if (status || err) window.history.replaceState({}, '', '/app/social');
  }, [toast]);

  if (loading) return <LoadingBlock rows={5} />;
  if (error || !data) return <ErrorState message={error || ''} onRetry={reload} />;

  const connect = (platform: SocialPlatform) => {
    if (!OAUTH_PLATFORMS.includes(platform)) return;
    setBusy(platform);
    window.location.assign(`/api/social/${platform}/connect`);
  };
  const disconnect = async (platform: SocialPlatform) => {
    if (!window.confirm(`Disconnect ${PLATFORMS[platform].name}? Scheduled posts for this account will need attention.`)) return;
    setBusy(platform);
    try {
      await api.disconnectSocial(platform);
      set(data.map((account) => account.platform === platform ? { ...account, status: 'not_connected', handle: undefined } : account));
      toast(`${PLATFORMS[platform].name} disconnected.`);
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(null); }
  };

  return (
    <div className="enter">
      <PageHeader title="Social media accounts" lead="Connect real business accounts through each platform's own secure sign-in. OLISKEY never asks for your social media password." />
      <div className="mt-5 flex gap-3 rounded-card border border-line bg-surface p-4">
        <ShieldCheck size={21} className="mt-0.5 shrink-0 text-good" />
        <div><p className="text-small font-semibold">Your account stays yours</p><p className="mt-1 text-caption text-muted">You choose the permissions. Tokens are encrypted before they are saved. Disconnecting stops future scheduled posts to that account.</p></div>
      </div>
      <ul className="mt-5 grid gap-3 md:grid-cols-2 grid-cols-1">
        {data.map((account: SocialAccount) => {
          const name = PLATFORMS[account.platform].name;
          const supported = OAUTH_PLATFORMS.includes(account.platform);
          const connected = account.status === 'connected';
          return (
            <li key={account.platform} className="card flex items-start gap-4 p-4">
              <BrandTile platform={account.platform} size={48} muted={!connected} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2"><p className="text-[16px] font-semibold">{name}</p>
                  {connected ? <Badge tone="good"><Check size={13} aria-hidden="true" />Connected</Badge> : <Badge tone="neutral">{supported ? 'Not connected' : 'Separate setup'}</Badge>}
                </div>
                <p className="mt-1 break-words text-caption text-muted">{connected ? account.handle || 'Account connected' : NOTES[account.platform]}</p>
                <div className="mt-3">
                  {connected
                    ? <ActionButton busy={busy === account.platform} kind="secondary" onClick={() => disconnect(account.platform)}><Link2Off size={15}/> Disconnect</ActionButton>
                    : supported
                      ? <ActionButton busy={busy === account.platform} onClick={() => connect(account.platform)}>Connect {name}</ActionButton>
                      : <p className="text-caption text-muted">Not available for scheduled feed posts yet.</p>}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="mt-5 text-caption text-muted">A platform may require OLISKEY Lab to pass its app review before real customers can connect. TikTok also requires an approved Direct Post setup. A connection will only show as connected after the platform returns a real account and access token. Each business can connect one account per platform for now; choosing between several Pages or Business Profile locations is not available yet.</p>
    </div>
  );
}
