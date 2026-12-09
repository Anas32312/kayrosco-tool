'use client';

import { useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Dialog, Empty, Field, Input, Notice, PageHeader, Select, Textarea } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

interface Takedown {
  id: string;
  requester: string;
  requesterContact: string | null;
  scope: 'author' | 'item' | 'place';
  reason: string | null;
  status: 'received' | 'in_progress' | 'done' | 'rejected';
  receivedAt: string;
  dueAt: string;
  doneAt: string | null;
  handledBy: string | null;
  authorHandle: string | null;
  itemTitle: string | null;
  itemUrl: string | null;
  placeSlug: string | null;
  open: boolean;
  hoursLeft: number | null;
  overdue: boolean;
}
interface AuthorHit {
  id: string;
  handle: string;
  displayName: string | null;
  source: string;
  blocked: boolean;
}
interface PlaceRow {
  id: string;
  name: string;
  slug: string;
}

const STATUS_TONE = { received: 'warn', in_progress: 'accent', done: 'good', rejected: 'neutral' } as const;
const target = (t: Takedown) => (t.scope === 'author' ? `Creator ${t.authorHandle ?? '(removed)'}` : t.scope === 'place' ? `Place ${t.placeSlug ?? '(removed)'}` : `Item ${t.itemTitle ?? t.itemUrl ?? '(removed)'}`);

function NewRequest({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [scope, setScope] = useState<'author' | 'item' | 'place'>('author');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<AuthorHit[]>([]);
  const [targetId, setTargetId] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const places = useLoad<{ items: PlaceRow[] }>(open && scope === 'place' ? 'places' : null);

  async function search() {
    setError(undefined);
    try {
      setHits((await api<{ authors: AuthorHit[] }>(`takedowns/targets?q=${encodeURIComponent(query)}`)).authors);
    } catch (err) {
      setError(errorText(err));
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    try {
      await api('takedowns', { method: 'POST', body: { requester: form.get('requester'), requesterContact: String(form.get('contact') ?? '') || undefined, scope, targetId, reason: String(form.get('reason') ?? '') || undefined } });
      onCreated();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onClose={onClose} title="Record a takedown request">
      <form onSubmit={submit} className="space-y-3">
        <Field label="Who asked" hint="Name or organisation">
          <Input name="requester" required maxLength={300} />
        </Field>
        <Field label="Contact (optional)">
          <Input name="contact" maxLength={300} />
        </Field>
        <Field label="What to remove">
          <Select value={scope} onChange={(e) => { setScope(e.target.value as typeof scope); setTargetId(''); }}>
            <option value="author">Everything by one creator (and block them)</option>
            <option value="place">One place (hide it, unpublish its content)</option>
            <option value="item">One item (paste its id)</option>
          </Select>
        </Field>
        {scope === 'author' && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <Input aria-label="Search creators" placeholder="Search by name or handle" value={query} onChange={(e) => setQuery(e.target.value)} />
              <Button onClick={() => void search()} disabled={query.trim().length < 2}>Search</Button>
            </div>
            {hits.map((h) => (
              <label key={h.id} className="flex items-center gap-2 text-sm">
                <input type="radio" name="author" checked={targetId === h.id} onChange={() => setTargetId(h.id)} />
                {h.displayName ?? h.handle} <span className="text-muted">{h.handle} · {h.source}</span>
                {h.blocked && <Badge tone="bad">blocked</Badge>}
              </label>
            ))}
          </div>
        )}
        {scope === 'place' && (
          <Select aria-label="Place" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">Choose a place…</option>
            {places.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        )}
        {scope === 'item' && <Input aria-label="Item id" placeholder="Item id (from the review queue)" value={targetId} onChange={(e) => setTargetId(e.target.value.trim())} />}
        <Field label="Reason (optional)">
          <Textarea name="reason" rows={3} maxLength={4000} />
        </Field>
        {error && <Notice tone="bad">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !targetId}>Record request</Button>
        </div>
      </form>
    </Dialog>
  );
}

export default function TakedownsPage() {
  const user = useUser();
  const { data, error, reload } = useLoad<{ items: Takedown[] }>(user.can('takedowns:manage') ? 'takedowns' : null);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<Takedown>();
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string }>();

  if (!user.can('takedowns:manage')) return <Notice tone="warn">Your role cannot handle takedown requests.</Notice>;

  async function act(fn: () => Promise<string>) {
    setMessage(undefined);
    try {
      setMessage({ tone: 'good', text: await fn() });
    } catch (err) {
      setMessage({ tone: 'bad', text: errorText(err) });
    }
    setConfirm(undefined);
    await reload();
  }
  const execute = (t: Takedown) =>
    act(async () => {
      const r = await api<{ itemsTakenDown: number; wereLive: number; authorBlocked: boolean; placeDeactivated: boolean }>(`takedowns/${t.id}/execute`, { method: 'POST', body: {} });
      return `Done: ${r.itemsTakenDown} items removed (${r.wereLive} were live)${r.authorBlocked ? ', creator blocked' : ''}${r.placeDeactivated ? ', place hidden' : ''}.`;
    });
  const setStatus = (t: Takedown, status: 'in_progress' | 'rejected') =>
    act(async () => {
      const note = status === 'rejected' ? (window.prompt('Why is this request rejected?') ?? undefined) : undefined;
      await api(`takedowns/${t.id}/status`, { method: 'POST', body: { status, ...(note && { note }) } });
      return status === 'rejected' ? 'Request rejected.' : 'Marked as in progress.';
    });

  return (
    <div className="space-y-4">
      <PageHeader title="Takedown requests" description="A creator or owner asks for content to go. Requests are carried out within 72 hours: the content leaves the API at once and is not collected again." actions={<Button variant="primary" onClick={() => setAdding(true)}>Record request</Button>} />
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {data && data.items.length === 0 && <Empty title="No requests">Nothing has been asked of us.</Empty>}
      <div className="space-y-3">
        {data?.items.map((t) => (
          <Card key={t.id} className="space-y-2 p-4" role="group" aria-label={`Request from ${t.requester}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{t.requester}</span>
              <Badge tone={STATUS_TONE[t.status]}>{t.status.replace('_', ' ')}</Badge>
              {t.open && <Badge tone={t.overdue ? 'bad' : (t.hoursLeft ?? 99) < 24 ? 'warn' : 'neutral'}>{t.overdue ? `overdue by ${Math.abs(Math.round(t.hoursLeft ?? 0))} h` : `${Math.round(t.hoursLeft ?? 0)} h left`}</Badge>}
              <span className="ml-auto text-xs text-muted">received {relativeTime(t.receivedAt)}</span>
            </div>
            <p className="text-sm">{target(t)}</p>
            {t.reason && <p className="text-sm text-muted">{t.reason}</p>}
            {t.requesterContact && <p className="text-xs text-muted">Contact: {t.requesterContact}</p>}
            {t.open && (
              <div className="flex flex-wrap gap-2">
                {t.status === 'received' && <Button size="sm" onClick={() => void setStatus(t, 'in_progress')}>Start</Button>}
                <Button size="sm" variant="danger" onClick={() => setConfirm(t)}>Carry out…</Button>
                <Button size="sm" onClick={() => void setStatus(t, 'rejected')}>Reject</Button>
              </div>
            )}
            {!t.open && t.doneAt && <p className="text-xs text-muted">Closed {relativeTime(t.doneAt)}{t.handledBy ? ` by ${t.handledBy}` : ''}</p>}
          </Card>
        ))}
      </div>
      <NewRequest open={adding} onClose={() => setAdding(false)} onCreated={() => void reload()} />
      <Dialog open={!!confirm} onClose={() => setConfirm(undefined)} title="Carry out this takedown?">
        <p className="mb-4 text-sm">{confirm && target(confirm)}. The text, title and picture link are erased and cannot be restored. The creator or place is not collected again.</p>
        <div className="flex justify-end gap-2">
          <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button variant="danger" onClick={() => confirm && void execute(confirm)}>Remove now</Button>
        </div>
      </Dialog>
    </div>
  );
}
