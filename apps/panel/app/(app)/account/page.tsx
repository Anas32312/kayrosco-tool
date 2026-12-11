'use client';

import QRCode from 'qrcode';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Field, Input, Notice, PageHeader } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { useLoad } from '@/lib/use-load';

interface Status {
  enabled: boolean;
  enabledAt: string | null;
  recoveryCodesLeft: number;
  /** The owner requires it for this user's role. */
  required: boolean;
}
interface Setup {
  secret: string;
  otpauthUrl: string;
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return (
    <Notice tone="warn">
      <p className="mb-2 font-medium">Recovery codes — save them now, they are shown only once.</p>
      <p className="mb-2">Each one signs you in once if you lose your phone. Keep them somewhere other than the phone.</p>
      <ul aria-label="Recovery codes" className="mb-3 grid max-w-xs grid-cols-2 gap-x-6 gap-y-1 font-mono text-sm">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ul>
      <Button size="sm" onClick={onDone}>I have saved them</Button>
    </Notice>
  );
}

function TwoFactor() {
  const { data, error, reload } = useLoad<Status>('auth/2fa');
  const [setup, setSetup] = useState<Setup>();
  const [qr, setQr] = useState<string>();
  const [codes, setCodes] = useState<string[]>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const router = useRouter();

  // The picture is drawn in the browser: the secret is never sent to a QR service.
  useEffect(() => {
    if (!setup) return setQr(undefined);
    let current = true;
    void QRCode.toDataURL(setup.otpauthUrl, { margin: 1, width: 200 }).then((url) => current && setQr(url));
    return () => {
      current = false;
    };
  }, [setup]);

  async function run(event: FormEvent<HTMLFormElement>, fn: (form: FormData) => Promise<void>) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setFailure(undefined);
    try {
      await fn(new FormData(form));
      form.reset();
      await reload();
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();

  return (
    <section aria-labelledby="two-factor" className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 id="two-factor" className="text-base font-semibold">Two-factor sign-in</h2>
        {data && <Badge tone={data.enabled ? 'good' : 'warn'}>{data.enabled ? 'on' : 'off'}</Badge>}
      </div>
      <p className="max-w-2xl text-sm text-muted">With it on, signing in needs your password and a six-digit code from an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, Aegis, 1Password…). A stolen password alone is then not enough.</p>
      {data?.required && !data.enabled && <Notice tone="warn">Your organisation requires two-factor sign-in for your role. Set it up below; the rest of the panel opens as soon as it is on.</Notice>}
      {(failure ?? error) && <Notice tone="bad">{failure ?? error}</Notice>}
      {codes && <RecoveryCodes codes={codes} onDone={() => setCodes(undefined)} />}

      {data && !data.enabled && !setup && (
        <form onSubmit={(e) => void run(e, async (f) => setSetup(await api<Setup>('auth/2fa/setup', { method: 'POST', body: { password: f.get('password') } })))} className="flex flex-wrap items-end gap-2">
          <Field label="Your password"><Input name="password" type="password" autoComplete="current-password" required /></Field>
          <Button type="submit" variant="primary" disabled={busy}>Set up two-factor</Button>
        </form>
      )}

      {data && !data.enabled && setup && (
        <Card className="max-w-2xl space-y-3 p-4">
          <p className="text-sm"><span className="font-medium">1.</span> In your authenticator app, add an account and scan this picture — or type the key by hand.</p>
          <div className="flex flex-wrap items-center gap-4">
            {/* A data: URL made in this browser. */}
            {qr ? <img src={qr} alt="QR code for your authenticator app" width={200} height={200} className="rounded border border-line" /> : <div className="h-[200px] w-[200px]" />}
            <div className="space-y-1 text-sm">
              <div className="text-xs text-muted">Key</div>
              <code className="block break-all rounded bg-canvas p-2 text-xs">{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
            </div>
          </div>
          <form
            onSubmit={(e) =>
              void run(e, async (f) => {
                const res = await api<{ recoveryCodes: string[] }>('auth/2fa/enable', { method: 'POST', body: { code: text(f, 'code') } });
                setSetup(undefined);
                setCodes(res.recoveryCodes);
                // If the rest of the panel was held back until this was done, it opens now.
                router.refresh();
              })
            }
            className="flex flex-wrap items-end gap-2"
          >
            <Field label="2. Enter the six-digit code the app shows"><Input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required /></Field>
            <Button type="submit" variant="primary" disabled={busy}>Switch on</Button>
            <Button onClick={() => setSetup(undefined)}>Cancel</Button>
          </form>
        </Card>
      )}

      {data?.enabled && (
        <div className="space-y-4">
          <p className="text-sm">{data.recoveryCodesLeft} recovery {data.recoveryCodesLeft === 1 ? 'code' : 'codes'} left.{data.recoveryCodesLeft <= 3 ? ' Make new ones soon.' : ''}</p>
          <form
            onSubmit={(e) => void run(e, async (f) => setCodes((await api<{ recoveryCodes: string[] }>('auth/2fa/recovery-codes', { method: 'POST', body: { code: text(f, 'code') } })).recoveryCodes))}
            className="flex flex-wrap items-end gap-2"
          >
            <Field label="Code from the app"><Input name="code" inputMode="numeric" autoComplete="one-time-code" required /></Field>
            <Button type="submit" disabled={busy}>Make new recovery codes</Button>
          </form>
          {data.required && <p className="text-sm text-muted">Two-factor is required for your role, so it cannot be switched off here.</p>}
          {!data.required && <form
            onSubmit={(e) => void run(e, async (f) => void (await api('auth/2fa/disable', { method: 'POST', body: { password: f.get('password'), code: text(f, 'code') } })))}
            className="flex flex-wrap items-end gap-2"
          >
            <Field label="Your password"><Input name="password" type="password" autoComplete="current-password" required /></Field>
            <Field label="Code from the app, or a recovery code"><Input name="code" autoComplete="one-time-code" required /></Field>
            <Button type="submit" variant="danger" disabled={busy}>Switch two-factor off</Button>
          </form>}
        </div>
      )}
    </section>
  );
}

export default function AccountPage() {
  const user = useUser();
  return (
    <div className="space-y-6">
      <PageHeader title="Your account" description={`${user.displayName} · ${user.email} · ${user.role}`} />
      <TwoFactor />
    </div>
  );
}
