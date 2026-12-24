import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, Sparkles, XCircle } from 'lucide-react';
import { useApp } from '../app/context';
import { Badge, ErrorState, LoadingBlock, PageHeader, useLoad, useToast } from '../components/ui';
import { PLATFORMS } from './Grow';
import type { SocialCaptionSuggestion, SocialPlatform, SocialPost } from '../../shared/types';

const WEEK_DAYS = [{ value: 1, label: 'Mon' }, { value: 2, label: 'Tue' }, { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' }, { value: 0, label: 'Sun' }];
const POSTING_PLATFORMS: SocialPlatform[] = ['facebook','instagram','youtube','linkedin','google'];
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
  const [queueTime, setQueueTime] = useState(() => { const d = new Date(Date.now() + 60 * 60 * 1000); const pad = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; });
  const [queueItems, setQueueItems] = useState<{ id: string; title: string; caption: string; media: { url: string; type: 'image'|'video' }[]; scheduledAt: string; suggestions: SocialCaptionSuggestion[] }[]>([]);
  const [days, setDays] = useState<number[]>([1,2,3,4,5]);
  const [times, setTimes] = useState<string[]>(['09:00','13:00','18:00']);
  const [selected, setSelected] = useState<SocialPlatform[]>([]);
  const [suggestions, setSuggestions] = useState<SocialCaptionSuggestion[]>([]);
  const [busy, setBusy] = useState(false);
  const timezone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Lagos', []);
  const connected = (accounts || []).filter((a) => a.status === 'connected' && POSTING_PLATFORMS.includes(a.platform));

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
    if (!days.length || !times.length) { toast('Choose at least one day and one posting time.', 'bad'); return; }
    const now = new Date();
    const slots = days.flatMap((day) => times.map((clock) => {
      const [hour, minute] = clock.split(':').map(Number);
      const delta = (day - now.getDay() + 7) % 7;
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + delta, hour, minute, 0, 0);
      if (date.getTime() < now.getTime() + 60_000) date.setDate(date.getDate() + 7);
      return date;
    }));
    const targetsCount = slots.length * selected.length;
    if (targetsCount > 200) { toast('This schedule is too large. Use fewer days, times or accounts for one post.', 'bad'); return; }
    setBusy(true);
    try {
      const created = await api.createPost({ title, caption, media: mediaUrl.trim() ? [{ url: mediaUrl.trim(), type: mediaType }] : [], timezone });
      const targets = selected.flatMap((platform) => {
        const suggestion = suggestions.find((x) => x.platform === platform);
        return slots.map((slot) => ({ platform, scheduledAt: slot.toISOString(), caption: suggestion?.caption || caption, hashtags: suggestion?.hashtags || [] }));
      });
      const scheduled = await api.schedulePost(created.id, targets);
      setPosts([scheduled, ...(posts || [])]);
      setTitle(''); setCaption(''); setMediaUrl(''); setSuggestions([]);
      toast('Your post has been added to the publishing schedule.');
    } catch (e) { toast((e as Error).message, 'bad'); await reloadPosts(); }
    finally { setBusy(false); }
  };
  const addToQueue = () => {
    if (!caption.trim()) { toast('Write the post caption first.', 'bad'); return; }
    if (!selected.length) { toast('Choose the connected platforms first.', 'bad'); return; }
    const scheduled = new Date(queueTime);
    if (Number.isNaN(scheduled.getTime()) || scheduled.getTime() < Date.now() + 60_000) { toast('Choose a future date and time at least one minute from now.', 'bad'); return; }
    if (queueItems.length >= 30) { toast('The queue can hold up to 30 posts at a time.', 'bad'); return; }
    setQueueItems((current) => [...current, { id: crypto.randomUUID(), title, caption, media: mediaUrl.trim() ? [{ url: mediaUrl.trim(), type: mediaType }] : [], scheduledAt: scheduled.toISOString(), suggestions }].sort((a,b) => a.scheduledAt.localeCompare(b.scheduledAt)));
    setTitle(''); setCaption(''); setMediaUrl(''); setSuggestions([]);
    toast('Post added to your weekly queue.');
  };
  const scheduleQueue = async () => {
    if (!queueItems.length || !selected.length) { toast('Add posts and choose at least one connected platform.', 'bad'); return; }
    setBusy(true);
    try {
      const scheduled = await api.scheduleBatch(queueItems.map((item) => ({
        title: item.title, caption: item.caption, media: item.media, timezone,
        scheduledAt: item.scheduledAt,
        targets: selected.map((platform) => {
          const suggestion = item.suggestions.find((x) => x.platform === platform);
          return { platform, caption: suggestion?.caption || item.caption, hashtags: suggestion?.hashtags || [] };
        }),
      })));
      setPosts([...scheduled, ...(posts || [])].slice(0, 100));
      setQueueItems([]);
      toast(`${scheduled.length} different posts have been scheduled.`);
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
        <p className="mt-1 text-small text-muted">Create one post, repeat it on a weekly timetable, or add different posts to a queue and schedule them together.</p>
        <label className="mt-5 block text-small font-semibold" htmlFor="post-title">Post title (optional)</label>
        <input id="post-title" className="field mt-1 w-full" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Friday product highlight"/>
        <label className="mt-4 block text-small font-semibold" htmlFor="post-caption">What do you want to tell customers?</label>
        <textarea id="post-caption" className="field mt-1 min-h-28 w-full" value={caption} onChange={(e) => { setCaption(e.target.value); setSuggestions([]); }} placeholder="Write the main idea or draft caption..."/>
        <div className="mt-4">
          <label className="block text-small font-semibold" htmlFor="post-media-file">Upload a photo or video from your phone</label>
          <input id="post-media-file" className="field mt-1 w-full" type="file" accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime,video/webm" disabled={busy} onChange={async (e) => {
            const file = e.target.files?.[0]; if (!file) return;
            if (file.size > 150 * 1024 * 1024) { toast('Choose a file smaller than 150 MB.', 'bad'); e.target.value = ''; return; }
            setBusy(true);
            try { const uploaded = await api.uploadMedia(file); setMediaUrl(uploaded.url); setMediaType(uploaded.type); toast('Media uploaded and ready to use.'); }
            catch (error) { toast((error as Error).message, 'bad'); }
            finally { setBusy(false); e.target.value = ''; }
          }}/>
          <p className="mt-1 text-caption text-muted">JPG, PNG, WebP, GIF, MP4, MOV or WebM. Maximum 150 MB. Uploads are stored in your business media folder.</p>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto]">
          <div>
            <label className="block text-small font-semibold" htmlFor="post-media">Public image or video URL (optional)</label>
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
              const isConnected = account.status === 'connected' && POSTING_PLATFORMS.includes(account.platform);
              const active = selected.includes(account.platform);
              return <label key={account.platform} className={`flex items-center gap-2 rounded-control border p-3 text-small ${active ? 'border-accent bg-accent/10' : 'border-line'} ${!isConnected ? 'opacity-55' : 'cursor-pointer'}`}>
                <input type="checkbox" checked={active} disabled={!isConnected} onChange={() => toggle(account.platform)}/>
                <span>{PLATFORMS[account.platform].name}</span>
                {!isConnected && <span className="ml-auto text-[10px] text-muted">{POSTING_PLATFORMS.includes(account.platform) ? 'Not connected' : account.platform === 'tiktok' ? 'Approval needed' : account.platform === 'whatsapp' ? 'Messaging only' : 'Not enabled'}</span>}
              </label>;
            })}
          </div>
          {!connected.length && <p className="mt-3 rounded-control bg-surface p-3 text-caption text-muted">You have no real publishing accounts connected yet. <Link className="font-semibold text-accent-ink underline" to="/app/social">Connect your accounts</Link> first.</p>}
        </div>
        <div className="mt-5 rounded-control border border-line p-4">
          <p className="text-small font-semibold">Build a queue of different posts</p>
          <p className="mt-1 text-caption text-muted">Prepare several different posts, give each one its own date and time, then schedule the whole queue together.</p>
          <label className="mt-3 block text-small font-semibold" htmlFor="queue-time">When should this post go out?</label>
          <input id="queue-time" type="datetime-local" className="field mt-1 w-full sm:max-w-xs" value={queueTime} onChange={(e) => setQueueTime(e.target.value)}/>
          <button className="btn-secondary btn-sm mt-3" type="button" disabled={busy || !caption.trim() || !selected.length} onClick={addToQueue}>Add this post to queue</button>
          {queueItems.length > 0 && <div className="mt-4 space-y-2">
            <div className="flex items-center justify-between"><p className="text-small font-semibold">Queue ({queueItems.length}/30)</p><button className="btn-quiet btn-sm" type="button" onClick={() => setQueueItems([])}>Clear queue</button></div>
            {queueItems.map((item, index) => <div key={item.id} className="flex items-start justify-between gap-3 rounded-control bg-surface p-3">
              <div className="min-w-0"><p className="text-small font-semibold">{index + 1}. {item.title || 'Untitled post'}</p><p className="mt-1 line-clamp-2 text-caption text-muted">{item.caption}</p><p className="mt-1 text-caption text-accent-ink">{when(item.scheduledAt, timezone)}</p><p className="text-caption text-muted">{item.media.length ? 'Media attached' : 'Text post'}</p></div>
              <button className="btn-quiet btn-sm" type="button" aria-label="Remove queued post" onClick={() => setQueueItems((current) => current.filter((x) => x.id !== item.id))}>Remove</button>
            </div>)}
            <button className="btn-primary btn-sm w-full" type="button" disabled={busy || !selected.length} onClick={scheduleQueue}>{busy ? 'Scheduling…' : `Approve and schedule all ${queueItems.length} posts`}</button>
          </div>}
        </div>
        <div className="mt-5">
          <p className="text-small font-semibold">Which days should OLISKEY post?</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {WEEK_DAYS.map((day) => <label key={day.value} className={`rounded-control border px-3 py-2 text-small ${days.includes(day.value) ? 'border-accent bg-accent/10' : 'border-line'} cursor-pointer`}>
              <input className="mr-2" type="checkbox" checked={days.includes(day.value)} onChange={() => setDays((current) => current.includes(day.value) ? current.filter((x) => x !== day.value) : [...current, day.value])}/>{day.label}
            </label>)}
            <button className="btn-quiet btn-sm" type="button" onClick={() => setDays(days.length === 7 ? [] : [1,2,3,4,5,6,0])}>{days.length === 7 ? 'Clear days' : 'Every day'}</button>
          </div>
        </div>
        <div className="mt-4">
          <p className="text-small font-semibold">What time should each post go out?</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {times.map((time, index) => <div key={index} className="flex items-center gap-1">
              <input aria-label={`Posting time ${index + 1}`} type="time" className="field" value={time} onChange={(e) => setTimes((current) => current.map((x, i) => i === index ? e.target.value : x))}/>
              <button className="btn-quiet btn-sm" type="button" aria-label="Remove time" onClick={() => setTimes((current) => current.filter((_, i) => i !== index))}>×</button>
            </div>)}
            <button className="btn-secondary btn-sm" type="button" disabled={times.length >= 12} onClick={() => setTimes((current) => [...current, '16:00'])}>Add time</button>
          </div>
          <p className="mt-2 text-caption text-muted">Timezone: {timezone}. These selected days and times create the next 7 days of posts. Each post will be sent to every selected account at each slot.</p>
        </div>
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button className="btn-secondary btn-sm" disabled={busy || !caption.trim() || !selected.length} onClick={generate}><Sparkles size={16}/> Create captions and hashtags</button>
          <span className="text-caption text-muted">{days.length * times.length * selected.length} platform posts in this plan</span>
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
      <p className="text-caption text-muted">A saved schedule is approved for automatic publishing. Uploaded media is stored in your business media folder. Posts publish when the connected platform and background service are active, even while you are offline.</p>
    </div>
  );
}
