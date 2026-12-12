import { useEffect, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';

const current = () => window.location.pathname + window.location.search;

export function navigate(to: string, replace = false) {
  window.history[replace ? 'replaceState' : 'pushState'](null, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** The current path and query string; re-renders on navigation. */
export function useLocation(): string {
  const [loc, setLoc] = useState(current());
  useEffect(() => {
    const on = () => setLoc(current());
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  return loc;
}

/** The part of the path after `base`, always starting with "/". */
export function useRoute(base: string): string {
  const loc = useLocation();
  const path = loc.split('?')[0]!;
  const rel = path.startsWith(base) ? path.slice(base.length) : path;
  return rel === '' ? '/' : rel.replace(/\/+$/, '') || '/';
}

export function Link({ to, children, onClick, ...rest }: { to: string; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={handle} {...rest}>
      {children}
    </a>
  );
}
