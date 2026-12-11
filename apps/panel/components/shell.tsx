'use client';

import { can, type Permission } from '@hub/core';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { cn } from '@/lib/format';
import type { SessionUser } from '@/lib/server';
import { Button } from './ui';

const UserContext = createContext<SessionUser | null>(null);

/** The signed-in user. Hiding a button is a courtesy only: the API checks the role on every call. */
export function useUser(): SessionUser & { can: (permission: Permission) => boolean } {
  const user = useContext(UserContext);
  if (!user) throw new Error('useUser outside the signed-in layout');
  return { ...user, can: (permission) => can(user.role, permission) };
}

const NAV: { href: string; label: string; permission?: Permission }[] = [
  { href: '/', label: 'Dashboard' },
  { href: '/review', label: 'Review queue', permission: 'content:read' },
  { href: '/library', label: 'Library', permission: 'content:read' },
  { href: '/places', label: 'Places', permission: 'places:manage' },
  { href: '/targets', label: 'Watch targets', permission: 'targets:read' },
  { href: '/sources', label: 'Sources', permission: 'sources:read' },
  { href: '/takedowns', label: 'Takedowns', permission: 'takedowns:manage' },
  { href: '/integrations', label: 'Integrations', permission: 'integrations:manage' },
  { href: '/admin', label: 'Team & audit', permission: 'users:read' },
];

export function Shell({ user, children }: { user: SessionUser; children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [leaving, setLeaving] = useState(false);
  // Two-factor is required of this user and not set up yet: nothing else will answer, so go there.
  const held = user.twoFactorSetupRequired === true;
  useEffect(() => {
    if (held && !pathname.startsWith('/account')) router.replace('/account');
  }, [held, pathname, router]);

  async function signOut() {
    setLeaving(true);
    await fetch('/api/session', { method: 'DELETE' }).catch(() => undefined);
    router.replace('/login');
    router.refresh();
  }

  return (
    <UserContext.Provider value={user}>
      <div className="flex min-h-full flex-col">
        <header className="border-b border-line bg-surface">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2.5">
            <Link href="/" className="text-sm font-semibold tracking-tight">
              Albania Content Hub
            </Link>
            <nav aria-label="Main" className="flex flex-wrap items-center gap-1">
              {NAV.filter((item) => !held && (!item.permission || can(user.role, item.permission))).map((item) => {
                const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? 'page' : undefined}
                    className={cn('rounded-md px-2.5 py-1.5 text-sm', active ? 'bg-canvas font-medium text-ink' : 'text-muted hover:bg-canvas hover:text-ink')}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            <div className="ml-auto flex items-center gap-3 text-sm">
              <Link href="/account" aria-current={pathname.startsWith('/account') ? 'page' : undefined} className="text-muted underline-offset-2 hover:text-ink hover:underline" title="Your account and two-factor sign-in">
                {user.displayName} · {user.role}
              </Link>
              <Button size="sm" variant="ghost" onClick={signOut} disabled={leaving}>
                Sign out
              </Button>
            </div>
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">{held && !pathname.startsWith('/account') ? null : children}</main>
      </div>
    </UserContext.Provider>
  );
}
