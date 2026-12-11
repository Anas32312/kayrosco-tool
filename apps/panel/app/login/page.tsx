'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { safeNext } from '@/lib/safe';
import { Suspense, useState, type FormEvent } from 'react';
import { Button, Card, Field, Input, Notice } from '@/components/ui';

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  /** Set once the password was accepted and the account asks for a code as well. */
  const [needsCode, setNeedsCode] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: form.get('email'), password: form.get('password'), ...(needsCode && { code: String(form.get('code') ?? '').trim() }) }) });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string; twoFactorRequired?: boolean };
        if (body.twoFactorRequired && !needsCode) {
          // Not an error yet: show the second step.
          setNeedsCode(true);
          return;
        }
        setError(body.message ?? 'Sign-in failed');
        return;
      }
      // Only ever return to a page of this site.
      router.replace(safeNext(params.get('next'), window.location.origin));
      router.refresh();
    } catch {
      setError('The panel could not reach its server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="E-mail">
        <Input name="email" type="email" autoComplete="username" required autoFocus />
      </Field>
      <Field label="Password">
        <Input name="password" type="password" autoComplete="current-password" required />
      </Field>
      {needsCode ? (
        <Field label="Code from your authenticator app" hint="Six digits. Lost your phone? Enter one of your recovery codes instead.">
          <Input name="code" inputMode="text" autoComplete="one-time-code" required autoFocus maxLength={20} />
        </Field>
      ) : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
      <Button type="submit" variant="primary" className="w-full" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <div className="flex min-h-full items-center justify-center p-4">
      <Card className="w-full max-w-sm p-6">
        <h1 className="mb-1 text-lg font-semibold tracking-tight">Albania Content Hub</h1>
        <p className="mb-5 text-sm text-muted">Sign in to the control panel.</p>
        <Suspense>
          <LoginForm />
        </Suspense>
      </Card>
    </div>
  );
}
