import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Api } from '../lib/api';
import { HttpApi } from '../lib/api';
import type { Session } from '../../shared/types';

interface Ctx { api: Api; session: Session | null; loading: boolean; refresh: () => Promise<void> }
const AppCtx = createContext<Ctx | null>(null);
export const useApp = () => { const c = useContext(AppCtx); if (!c) throw new Error('outside provider'); return c; };

const http = new HttpApi();

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const api: Api = http;
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    setLoading(true);
    try { setSession(await api.session()); } catch { setSession(null); } finally { setLoading(false); }
  }, [api]);
  useEffect(() => { refresh(); }, [refresh]);
  return <AppCtx.Provider value={{ api, session, loading, refresh }}>{children}</AppCtx.Provider>;
};
