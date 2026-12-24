import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, CheckCircle2, ImagePlus, Sparkles, Video, XCircle } from 'lucide-react';
import { useApp } from '../app/context';
import { Badge, ErrorState, LoadingBlock, PageHeader, useLoad, useToast } from '../components/ui';
import { PLATFORMS } from './Grow';
import type { SocialCaptionSuggestion, SocialPlatform, SocialPost } from '../../shared/types';

const localDateTime = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const when = (value: string, timezone: string) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: timezone }).format(new Date(value));

export default function Planner() {
  const { api, session } = useApp();
  const toast = useToast();
  const { data: accounts, error: accountError, loading: accountLoading, reload: reloadAccounts } = useLoad(() => api.social(), [api]);
  const { data: posts, error: postError, loading: postLoading, reload: reloadPosts, set: setPosts } = useLoad(() => api.posts(), [api]);
  const [title, setTitle] = useState('');
  const [caption, setCaption] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [mediaType, setMediaType] = useState<'image'|'video'>('image');
  const [scheduledAt, setScheduledAt] = useState(() => localDateTime(new Date(Date.now() + 60 * 60 * 1000)));
  const [selected, setSelected] = useState<SocialPlatform[]>([]);
  const [suggestions, setSuggestions] = useState<SocialCaptionSuggestion[]>([]);
  const [busy, setBusy] = useState(false);
  const timezone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Lagos', []);
  const connected = (accounts || []).filter((a) => a.status === 'connected');

  const toggle = (platform: SocialPlatform) => {
    setSelected((current) => current.includes(platform) ? current.filter((p) => p !== platform) : [...current, platform]);
    setSuggestions([]);
  };
  const generate = async () => {
    if (!caption.trim() || !selected.length) { toast('Add a draft caption and choose the connected platforms first.', 'bad'); return; }
    setBusy(true);
    try {
      const result = await api.generateSocialCaptions({ caption, platforms: selected, business: session?.org?.name || 'Business' });
      setSuggestions(result);
      toast('Platform captions and hashtags are ready. Review them before scheduling.');
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const saveDraft = async () => {
    if (!caption.trim() && !mediaUrl.trim()) { toast('Add some post content first.', 'bad'); return; }
    setBusy(true);
    try {
      const created = await api.createPost({ title, caption, media: mediaUrl.trim() ? [{ url: mediaUrl.trim(), type: mediaType }] : [], timezone });
      setPosts([created, ...(posts || [])]);
      setTitle(''); setCaption(''); setMediaUrl(''); setSuggestions([]);
      toast('Draft saved.');
    } catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };
  const schedule = async () => {
    if (!caption.trim()) { toast('Write the post caption first.', 'bad'); return; }
    if (!selected.length) { toast('Choose at least one connected account.', 'bad'); return; }
    const time = new Date(scheduledAt);
    if (Number.isNaN(time.getTime()) || time.getTime() < Date.now() + 60_000) { toast('Choose a future posting time.', 'bad'); return; }
    setBusy(true);
    try {
      const created = await api.createPost({ title, caption, media: mediaUrl.trim() ? [{ url: mediaUrl.trim(), type: mediaType }] : [], timezone });
      const targets = selected.map((platform) => {
        const suggestion = suggestions.find((x) => x.platform === platform);
        return { platform, scheduledAt: time.toISOString(), caption: suggestion?.caption || caption, hashtags: suggestion?.hashtags || [] };
      });
      const scheduled = await api.schedulePost(created.id, targets);
      setPosts([scheduled, ...(posts || [])]);
      setTitle(''); setCaption(''); setMediaUrl(''); setSuggestions([]);
      toast('Your post has been added to the publishing schedule.');
    } catch (e) { toast((e as Error).message, 'bad'); await reloadPosts(); }
    finally { setBusy(false); }
  };
  const cancel = async (post: SocialPost) => {
    setBusy(true);
    try { const updated = await api.cancelPost(post.id); setPosts((posts || []).map((p) => p.id === updated.id ? updated : p)); toast('Post cancelled.'); }
    catch (e) { toast((e as Error).message, 'bad'); }
    finally { setBusy(false); }
  };

  if (accountLoading || postLoading) return <LoadingBlock rows={6} />;
  if (accountError || postError || !accounts || !posts) return <ErrorState message={accountError || postError || 'Could not load your planner.'} onRetry={() => { reloadAccounts(); reloadPosts(); }} />;

  return (
    <div className="enter space-y-7">
      <PageHeader title="Weekly post planner" lead="Prepare your posts once. Choose the accounts and times, then let Oliskey handle the publishing while you are away." />
      <section className="card p-5 sm:p-6">
        <div className="flex items-center gap-2"><CalendarClock size={20}/><h2 className="text-card">Create a post</h2></div>
        <p className="mt-1 text-small text-muted">Make one post at a time and add it to any day or hour in your week.</p>
        <label className="mt-5 block text-small font-semibold" htmlFor="post-title">Post title (optional)</label>
        <input id="post-title" className="field mt-1 w-full" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Friday product highlight"/>
        <label className="mt-4 block text-small font-semibold" htmlFor="post-caption">What do you want to tell customers?</label>
        <textarea id="post-caption" className="field mt-1 min-h-28 w-full" value={caption} onChange={(e) => { setCaption(e.target.value); setSuggestions([]); }} placeholder="Write the main idea or draft caption..."/>
        <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto]">
          <div>
            <label className="block text-small font-semibold" htmlFor="post-media">Image or video link (optional)</label>
            <input id="post-media" className="field mt-1 w-full" value={mediaUrl} onChange={(e) => setMediaUrl(e.target.value)} placeholder="https://..."/>
          </div>
          <div>
            <label className="block text-small font-semibold" htmlFor="post-media-type">Media type</label>
            <select id="post-media-type" className="field mt-1 w-full" value={mediaType} onChange={(e) => setMediaType(e.target.value as 'image'|'video')}><option value="image">Image</option><option value="video">Video</option></select>
          </div>
        </div>
        <div className="mt-5">
          <p className="text-small font-semibold">Where should this post go?</p>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {accounts.map((account) => {
              const isConnected = account.status === 'connected';
              const active = selected.includes(account.platform);
              return <label key={account.platform} className={`flex items-center gap-2 rounded-control border p-3 text-small ${active ? 'border-accent bg-accent/10' : 'border-line'} ${!isConnected ? 'opacity-55' : 'cursor-pointer'}`}>
                <input type="checkbox" checked={active} disabled={!isConnected} onChange={() => toggle(account.platform)}/>
                <span>{PLATFORMS[account.platform].name}</span>
                {!isConnected && <span className="ml-auto text-[10px] text-muted">Not connected</span>}
              </label>;
            })}
          </div>
          {!connected.length && <p className="mt-3 rounded-control bg-surface p-3 text-caption text-muted">You have no connected social accounts yet. <Link className="font-semibold text-accent-ink underline" to="/app/social">Connect your accounts</Link> first. Automatic publishing will remain off until each platform connection is approved.</p>}
        </div>
        <div className="mt-5 flex flex-wrap items-end gap-3">
          <div className="min-w-[220px] flex-1">
            <label className="block text-small font-semibold" htmlFor="post-time">Posting date and time</label>
            <input id="post-time" type="datetime-local" className="field mt-1 w-full" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)}/>
            <p className="mt-1 text-caption text-muted">Your device timezone: {timezone}</p>
          </div>
          <button className="btn-secondary btn-sm" disabled={busy || !caption.trim() || !selected.length} onClick={generate}><Sparkles size={16}/> Create captions and hashtags</button>
        </div>
        {suggestions.length > 0 && <div className="mt-4 space-y-3 rounded-control bg-surface p-4">
          <p className="text-small font-semibold">AI suggestions — review before scheduling</p>
          {suggestions.map((s) => <div key={s.platform}><p className="text-caption font-semibold">{PLATFORMS[s.platform].name}</p><p className="mt-1 whitespace-pre-wrap text-small">{s.caption}</p>{s.hashtags.length > 0 && <p className="mt-1 text-caption text-accent-ink">{s.hashtags.join(' ')}</p>}</div>)}
        </div>}
        <div className="mt-5 flex flex-wrap gap-2">
          <button className="btn-secondary btn-sm" disabled={busy} onClick={saveDraft}>Save draft</button>
          <button className="btn-primary btn-sm" disabled={busy || !connected.length || !selected.length} onClick={schedule}>{busy ? 'Saving…' : 'Approve and schedule'}</button>
        </div>
        <p className="mt-3 text-caption text-muted">By selecting “Approve and schedule”, you approve this post for the chosen accounts and time. You do not need to approve it again later.</p>
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between"><h2 className="text-card">Your posts</h2><Badge tone="neutral">{posts.length} saved</Badge></div>
        {posts.length === 0 ? <div className="card p-6 text-center"><p className="font-semibold">Your weekly plan is empty.</p><p className="mt-1 text-small text-muted">Create your first post above.</p></div> :
          <div className="space-y-3">{posts.map((post) => <article key={post.id} className="card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2"><p className="font-semibold">{post.title || 'Untitled post'}</p><Badge tone={post.status === 'published' ? 'good' : post.status === 'failed' ? 'bad' : post.status === 'scheduled' ? 'accent' : 'neutral'}>{post.status.replaceAll('_',' ')}</Badge></div>
            <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-small text-muted">{post.caption}</p>
            {post.targets.length > 0 && <div className="mt-3 space-y-2">{post.targets.map((target) => <div key={target.id} className="flex flex-wrap items-center justify-between gap-2 text-caption"><span>{PLATFORMS[target.platform].name} · {when(target.scheduledAt, post.timezone)}</span><span className="capitalize">{target.status.replaceAll('_',' ')}</span></div>)}</div>}
            {['draft','scheduled','failed'].includes(post.status) && <button className="btn-quiet btn-sm mt-3" disabled={busy} onClick={() => cancel(post)}><XCircle size={15}/> Cancel post</button>}
          </article>)}</div>}
      </section>
      <p className="text-caption text-muted">Publishing is not active yet. Social platforms must approve Oliskey Lab's API access and connect your real accounts before scheduled posts can go live. This planner currently saves drafts and schedules only for approved connected accounts.</p>
    </div>
  );
}
