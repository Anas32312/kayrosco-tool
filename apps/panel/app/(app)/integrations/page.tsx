'use client';

import { useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, Select, Switch } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

interface Key { id: string; name: string; prefix: string; active: boolean; rateLimitPerMinute: number; lastUsedAt: string | null; createdAt: string }
interface Delivery { id: string; event: string; status: string; attempts: number; lastStatusCode: number | null; lastError: string | null; createdAt: string }
interface Hook { id: string; url: string; events: string[]; active: boolean; deliveries: Delivery[] }
interface Channel { id: string; kind: 'slack' | 'telegram' | 'email'; name: string; enabled: boolean; target: string }

function Secret({ label, value, onDone }: { label: string; value: string; onDone: () => void }) {
  return (
    <Notice tone="warn">
      <p className="mb-1 font-medium">{label} — copy it now, it is shown only once.</p>
      <code className="block break-all rounded bg-canvas p-2 text-xs">{value}</code>
      <Button size="sm" className="mt-2" onClick={onDone}>I have saved it</Button>
    </Notice>
  );
}

function Keys() {
  const { data, error, reload } = useLoad<{ items: Key[] }>('api-keys');
  const [secret, setSecret] = useState<string>();
  const [err, setErr] = useState<string>();
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(undefined);
    try {
      const r = await api<{ key: string }>('api-keys', { method: 'POST', body: { name: f.get('name'), rateLimitPerMinute: Number(f.get('limit') || 120) } });
      setSecret(r.key);
      form.reset();
      await reload();
    } catch (x) {
      setErr(errorText(x));
    }
  }
  async function change(id: string, body: object) {
    setErr(undefined);
    try { await api(`api-keys/${id}`, { method: 'PATCH', body }); await reload(); } catch (x) { setErr(errorText(x)); }
  }
  async function remove(k: Key) {
    if (!window.confirm(`Delete key "${k.name}"? Sites using it stop working at once.`)) return;
    try { await api(`api-keys/${k.id}`, { method: 'DELETE' }); await reload(); } catch (x) { setErr(errorText(x)); }
  }
  return (
    <section aria-labelledby="keys" className="space-y-3">
      <h2 id="keys" className="text-base font-semibold">API keys</h2>
      <p className="text-sm text-muted">Each website or app gets its own key for <code>/v1</code>. Send it as <code>X-API-Key</code>. Only a fingerprint is stored here.</p>
      {secret && <Secret label="New API key" value={secret} onDone={() => setSecret(undefined)} />}
      {(err ?? error) && <Notice tone="bad">{err ?? error}</Notice>}
      <form onSubmit={create} className="flex flex-wrap items-end gap-2">
        <Field label="Name"><Input name="name" required maxLength={80} placeholder="Tourism website" /></Field>
        <Field label="Requests per minute"><Input name="limit" type="number" min={1} max={10000} defaultValue={120} /></Field>
        <Button type="submit" variant="primary">Create key</Button>
      </form>
      {data?.items.length === 0 && <Empty title="No keys yet" />}
      {data?.items.map((k) => (
        <Card key={k.id} className="flex flex-wrap items-center gap-3 p-3">
          <span className="font-medium">{k.name}</span>
          <code className="text-xs text-muted">{k.prefix}…</code>
          <Badge tone={k.active ? 'good' : 'neutral'}>{k.active ? 'active' : 'revoked'}</Badge>
          <span className="text-xs text-muted">{k.rateLimitPerMinute}/min · {k.lastUsedAt ? `used ${relativeTime(k.lastUsedAt)}` : 'never used'}</span>
          <span className="ml-auto flex gap-2">
            <Button size="sm" onClick={() => void change(k.id, { active: !k.active })}>{k.active ? 'Revoke' : 'Restore'}</Button>
            <Button size="sm" variant="danger" onClick={() => void remove(k)}>Delete</Button>
          </span>
        </Card>
      ))}
    </section>
  );
}

function Hooks() {
  const { data, error, reload } = useLoad<{ items: Hook[]; events: string[] }>('webhooks');
  const [secret, setSecret] = useState<string>();
  const [err, setErr] = useState<string>();
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(undefined);
    try {
      const r = await api<{ secret: string }>('webhooks', { method: 'POST', body: { url: f.get('url') } });
      setSecret(r.secret);
      form.reset();
      await reload();
    } catch (x) {
      setErr(errorText(x));
    }
  }
  async function run(fn: () => Promise<unknown>) {
    setErr(undefined);
    try { await fn(); await reload(); } catch (x) { setErr(errorText(x)); }
  }
  return (
    <section aria-labelledby="hooks" className="space-y-3">
      <h2 id="hooks" className="text-base font-semibold">Webhooks</h2>
      <p className="text-sm text-muted">We call your address when content is published or unpublished. Each call is signed: header <code>X-Hub-Signature</code> is <code>sha256=</code> + HMAC-SHA256 of the body with the secret. A failed call is retried for about a day.</p>
      {secret && <Secret label="Signing secret" value={secret} onDone={() => setSecret(undefined)} />}
      {(err ?? error) && <Notice tone="bad">{err ?? error}</Notice>}
      <form onSubmit={create} className="flex flex-wrap items-end gap-2">
        <Field label="Address"><Input name="url" required type="url" placeholder="https://example.al/hooks/content" className="min-w-80" /></Field>
        <Button type="submit" variant="primary">Add webhook</Button>
      </form>
      {data?.items.length === 0 && <Empty title="No webhooks yet" />}
      {data?.items.map((h) => (
        <Card key={h.id} className="space-y-2 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all font-medium">{h.url}</span>
            <Badge tone={h.active ? 'good' : 'neutral'}>{h.active ? 'active' : 'off'}</Badge>
            <span className="ml-auto flex items-center gap-2">
              <Switch label={`Switch ${h.url}`} checked={h.active} onChange={(active) => void run(() => api(`webhooks/${h.id}`, { method: 'PATCH', body: { active } }))} />
              <Button size="sm" variant="danger" onClick={() => window.confirm('Delete this webhook?') && void run(() => api(`webhooks/${h.id}`, { method: 'DELETE' }))}>Delete</Button>
            </span>
          </div>
          <p className="text-xs text-muted">Events: {h.events.join(', ')}</p>
          {h.deliveries.length > 0 && (
            <ul className="space-y-1 text-xs">
              {h.deliveries.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center gap-2">
                  <Badge tone={d.status === 'delivered' ? 'good' : d.status === 'failed' ? 'bad' : 'warn'}>{d.status}</Badge>
                  {d.event} · {relativeTime(d.createdAt)} · {d.attempts} {d.attempts === 1 ? 'try' : 'tries'}
                  {d.lastError && <span className="text-muted">{d.lastError}</span>}
                  {d.status === 'failed' && <Button size="sm" onClick={() => void run(() => api(`webhook-deliveries/${d.id}/retry`, { method: 'POST', body: {} }))}>Retry</Button>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      ))}
    </section>
  );
}

function Channels() {
  const { data, error, reload } = useLoad<{ items: Channel[]; telegramConfigured: boolean; emailConfigured: boolean }>('alert-channels');
  const [kind, setKind] = useState<'slack' | 'telegram' | 'email'>('slack');
  const [err, setErr] = useState<string>();
  const [info, setInfo] = useState<string>();
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(undefined);
    try {
      await api('alert-channels', { method: 'POST', body: { kind, name: f.get('name'), ...(kind === 'slack' ? { url: f.get('target') } : kind === 'email' ? { to: f.get('target') } : { chatId: f.get('target') }) } });
      form.reset();
      await reload();
    } catch (x) {
      setErr(errorText(x));
    }
  }
  async function run(fn: () => Promise<unknown>, done?: string) {
    setErr(undefined);
    setInfo(undefined);
    try { await fn(); if (done) setInfo(done); await reload(); } catch (x) { setErr(errorText(x)); }
  }
  return (
    <section aria-labelledby="channels" className="space-y-3">
      <h2 id="channels" className="text-base font-semibold">Alert channels</h2>
      <p className="text-sm text-muted">Where we tell you about a failing source, a used-up budget, a bad review, a sudden trend or a takedown close to its deadline. Email alerts are not built yet.</p>
      {data && !data.telegramConfigured && <Notice>Telegram needs <code>TELEGRAM_BOT_TOKEN</code> set on the server.</Notice>}
      {data && !data.emailConfigured && <Notice>E-mail is switched off. To use it, set <code>SMTP_HOST</code>, <code>SMTP_FROM</code>, <code>SMTP_USER</code> and <code>SMTP_PASSWORD</code> on the server (your own mail account; see the runbook).</Notice>}
      {(err ?? error) && <Notice tone="bad">{err ?? error}</Notice>}
      {info && <Notice tone="good">{info}</Notice>}
      <form onSubmit={create} className="flex flex-wrap items-end gap-2">
        <Field label="Type"><Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="slack">Slack</option><option value="telegram">Telegram</option><option value="email">E-mail</option></Select></Field>
        <Field label="Name"><Input name="name" required maxLength={80} placeholder="Ops" /></Field>
        <Field label={kind === 'slack' ? 'Incoming webhook address' : kind === 'email' ? 'E-mail address' : 'Chat id'}><Input name="target" required type={kind === 'email' ? 'email' : 'text'} className="min-w-72" placeholder={kind === 'slack' ? 'https://hooks.slack.com/services/…' : kind === 'email' ? 'you@example.al' : '-1001234567890'} /></Field>
        <Button type="submit" variant="primary">Add channel</Button>
      </form>
      {data?.items.length === 0 && <Empty title="No channels yet" />}
      {data?.items.map((c) => (
        <Card key={c.id} className="flex flex-wrap items-center gap-3 p-3">
          <span className="font-medium">{c.name}</span>
          <Badge>{c.kind}</Badge>
          <span className="text-xs text-muted">{c.target}</span>
          <span className="ml-auto flex items-center gap-2">
            <Switch label={`Switch ${c.name}`} checked={c.enabled} onChange={(enabled) => void run(() => api(`alert-channels/${c.id}`, { method: 'PATCH', body: { enabled } }))} />
            <Button size="sm" onClick={() => void run(() => api(`alert-channels/${c.id}/test`, { method: 'POST', body: {} }), `Test message sent to ${c.name}.`)}>Send test</Button>
            <Button size="sm" variant="danger" onClick={() => window.confirm('Delete this channel?') && void run(() => api(`alert-channels/${c.id}`, { method: 'DELETE' }))}>Delete</Button>
          </span>
        </Card>
      ))}
    </section>
  );
}

export default function IntegrationsPage() {
  const user = useUser();
  if (!user.can('integrations:manage')) return <Notice tone="warn">Your role cannot manage integrations.</Notice>;
  return (
    <div className="space-y-8">
      <PageHeader title="Integrations" description="How other systems read from the hub, and how the hub reaches you." />
      <Keys />
      <Hooks />
      {user.can('alerts:manage') && <Channels />}
    </div>
  );
}
