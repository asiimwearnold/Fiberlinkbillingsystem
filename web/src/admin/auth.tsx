import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createApi, type Api } from '../shared/api';

export interface Me {
  tenant: { slug: string; name: string };
  role: string | null;
  permissions: string[];
  publicBaseUrl?: string | null;
}

interface AuthValue {
  me: Me | null;
  api: Api;
  can: (permission: string) => boolean;
  signIn: (tenant: string, email: string, password: string) => Promise<void>;
  signOut: () => void;
  notice: string | null;
}

const TOKEN_KEY = 'admin_token';
const Ctx = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}

export function AuthProvider({ children, fetchImpl }: { children: ReactNode; fetchImpl?: typeof fetch }) {
  const [token, setToken] = useState<string | null>(() => window.sessionStorage.getItem(TOKEN_KEY));
  const [me, setMe] = useState<Me | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [booting, setBooting] = useState(() => window.sessionStorage.getItem(TOKEN_KEY) !== null);

  const signOut = useCallback(() => {
    window.sessionStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setMe(null);
  }, []);

  const api = useMemo(
    () =>
      createApi({
        getToken: () => window.sessionStorage.getItem(TOKEN_KEY),
        fetchImpl,
        onUnauthorized: () => {
          signOut();
          setNotice('Your session ended. Please sign in again.');
        },
      }),
    [fetchImpl, signOut],
  );

  // Restore who is signed in after a page reload.
  useEffect(() => {
    if (!token || me) {
      setBooting(false);
      return;
    }
    let alive = true;
    api
      .get<Me>('/v1/me')
      .then((m) => alive && setMe(m))
      .catch(() => undefined)
      .finally(() => alive && setBooting(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const signIn = useCallback(
    async (tenant: string, email: string, password: string) => {
      const res = await api.post<{ token: string }>('/v1/auth/login', { tenant, email, password });
      window.sessionStorage.setItem(TOKEN_KEY, res.token);
      setToken(res.token);
      setNotice(null);
      setMe(await api.get<Me>('/v1/me'));
      window.localStorage.setItem('admin_tenant', tenant);
    },
    [api],
  );

  const value: AuthValue = {
    me,
    api,
    notice,
    signIn,
    signOut,
    can: (p) => Boolean(me?.permissions.includes(p)),
  };
  if (booting) return null;
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
