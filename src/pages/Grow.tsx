import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart3, Facebook, Instagram, Linkedin, MapPin, MessageCircle, Music2, Plus, Youtube } from 'lucide-react';
import { useApp } from '../app/context';
import { Badge, ErrorState, LoadingBlock, useLoad } from '../components/ui';
import { HubHeader, PlanCard, RowLink, Segmented } from '../components/blocks';
import { BrandTile, Duo } from '../components/icons';
import type { SocialPlatform } from '../../shared/types';

export const PLATFORMS: Record<SocialPlatform, { name: string; icon: React.ElementType }> = {
  facebook: { name: 'Facebook', icon: Facebook }, instagram: { name: 'Instagram', icon: Instagram }, tiktok: { name: 'TikTok', icon: Music2 },
  youtube: { name: 'YouTube', icon: Youtube }, linkedin: { name: 'LinkedIn', icon: Linkedin }, whatsapp: { name: 'WhatsApp Business', icon: MessageCircle }, google: { name: 'Google Business Profile', icon: MapPin },
};

/** Grow: real social accounts and clear release states for features not yet available. */
export default function Grow() {
  const { api } = useApp();
  const [tab, setTab] = useState<'social' | 'ads' | 'content' | 'campaigns'>('social');
  const { data, error, loading, reload } = useLoad(() => api.social(), [api]);
  if (loading) return <LoadingBlock rows={5} />;
  if (error || !data) return <ErrorState message={error || ''} onRetry={reload} />;
  const connected = data.filter((s) => s.status === 'connected');
  const reach = connected.reduce((a, s) => a + (s.reach || 0), 0);

  return (
    <div className="enter">
      <HubHeader title="Grow Your Customers" lead="Marketing, social media and ads in one place." />
      <div className="mt-5"><Link to="/app/planner" className="card flex items-center justify-between gap-4 p-4 transition hover:-translate-y-0.5"><div><p className="font-semibold">Weekly post planner</p><p className="mt-1 text-small text-muted">Create posts, write platform captions and plan when they should go out.</p></div><span className="btn-primary btn-sm">Plan posts</span></Link></div>
      <div className="mt-5"><Segmented label="Grow" value={tab} onChange={setTab} options={[{ v: 'social', l: 'Social' }, { v: 'ads', l: 'Ads' }, { v: 'content', l: 'Content' }, { v: 'campaigns', l: 'Campaigns' }]} /></div>

      {tab === 'social' && (
        <div className="enter mt-5 grid gap-6 lg:grid-cols-2 grid-cols-1">
          <div className="space-y-4">
            <ul className="flex flex-wrap gap-3" aria-label="Social accounts">
              {data.map((s) => { const P = PLATFORMS[s.platform]; const on = s.status === 'connected'; return (
                <li key={s.platform}><Link to="/app/social" className="relative block rounded-[16px] shadow-[0_10px_20px_-14px_rgb(var(--shadow)/0.6)] transition-transform hover:-translate-y-0.5" aria-label={`${P.name}: ${on ? 'connected' : s.status === 'awaiting_platform_approval' ? 'awaiting approval' : 'not connected'}`}>
                  <BrandTile platform={s.platform} size={52} muted={!on} />{s.status === 'awaiting_platform_approval' && <span className="absolute -right-1 -top-1 h-3.5 w-3.5 rounded-full border-2 border-page bg-warn" aria-hidden="true" />}
                </Link></li>
              ); })}
              <li><Link to="/app/social" className="card grid h-[52px] w-[52px] place-items-center !rounded-[16px] text-ink" aria-label="Connect an account"><Plus size={24} aria-hidden="true" /></Link></li>
            </ul>
            <section className="card p-5">
              <h2 className="flex items-center gap-2 text-[17px] font-bold"><Duo icon={BarChart3} size={22} />Social Performance</h2>
              <p className="mt-2 text-[15px] text-muted">{connected.length ? <>Reach this month: <span className="tnum ml-1 text-[20px] font-bold text-ink">{reach.toLocaleString()}</span></> : 'Connect an account to see your reach, followers and best posts.'}</p>
            </section>
          </div>
          <div className="space-y-3">
            <RowLink to="/app/marketing#calendar" icon={BarChart3} title="Content Calendar" text="Plan, create and schedule posts" />
            <RowLink to="/app/marketing#content" icon={MessageCircle} title="Create Content" text="Images, videos and captions" />
            <RowLink hue="violet" to="/app/marketing#campaigns" icon={BarChart3} title="Run Ad Campaign" text="Reach more of the right customers" />
            <PlanCard to="/app/discovery" icon={BarChart3} title="Growth Plan" text="Your next marketing actions, based on your business." />
          </div>
        </div>
      )}

      {tab === 'ads' && <div className="enter mt-5"><Soon what="Ads" text="Plan an advert, approve the budget, and see what each enquiry cost — across Instagram, Facebook and Google." /></div>}
      {tab === 'content' && <div className="enter mt-5"><Soon what="Content" text="A calendar for every account, with post ideas drawn from your real customer questions." /></div>}
      {tab === 'campaigns' && <div className="enter mt-5"><Soon what="Campaigns" text="Group posts, adverts and offers into one campaign with one goal and one result." /></div>}
    </div>
  );
}

export const Soon: React.FC<{ what: string; text: string }> = ({ what, text }) => (
  <div className="card p-6">
    <Badge tone="accent">Coming next</Badge>
    <p className="mt-3 text-[17px] font-semibold">{what} arrives in the next release</p>
    <p className="mt-1 max-w-read text-small text-muted">{text}</p>
  </div>
);
