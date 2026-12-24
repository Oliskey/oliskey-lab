import React, { useEffect, useState } from 'react';

type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }> };

export function InstallAppButton({ compact = false }: { compact?: boolean }) {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null);
  const [installed, setInstalled] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    setInstalled(standalone);
    const onPrompt = (event: Event) => { event.preventDefault(); setPrompt(event as InstallPrompt); };
    const onInstalled = () => { setInstalled(true); setPrompt(null); setHelp(false); };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => { window.removeEventListener('beforeinstallprompt', onPrompt); window.removeEventListener('appinstalled', onInstalled); };
  }, []);
  if (installed) return null;
  const install = async () => {
    if (!prompt) { setHelp((value) => !value); return; }
    setBusy(true);
    try { await prompt.prompt(); const result = await prompt.userChoice; if (result.outcome === 'accepted') setInstalled(true); setPrompt(null); }
    finally { setBusy(false); }
  };
  return <div className="relative">
    <button type="button" onClick={install} disabled={busy} className={compact ? 'btn-quiet btn-sm' : 'btn-secondary btn-sm'}>{busy ? 'Opening…' : 'Install app'}</button>
    {help && <div role="status" className="absolute right-0 z-50 mt-2 w-72 rounded-2xl border border-line bg-surface p-4 text-small text-ink shadow-xl">
      <p className="font-semibold">Add OLISKEY Lab to your device</p>
      <p className="mt-2 text-muted">Android or computer: use your browser menu and choose Install app or Add to Home screen.</p>
      <p className="mt-2 text-muted">iPhone or iPad: tap Share in Safari, then choose Add to Home Screen.</p>
      <button type="button" className="mt-3 font-semibold text-accent-ink" onClick={() => setHelp(false)}>Close</button>
    </div>}
  </div>;
}
