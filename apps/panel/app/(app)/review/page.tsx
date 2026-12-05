'use client';

import { CATEGORIES, SUMMARY_LANGUAGES, type Category, type SummaryLanguage } from '@hub/core';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Dialog, Empty, Field, Input, Notice, PageHeader, Select, Textarea } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { cn, compact, percent, relativeTime, safeEmbedUrl, safeUrl } from '@/lib/format';
import { SHORTCUTS, commandFor, type ReviewCommand } from '@/lib/shortcuts';
import { useLoad } from '@/lib/use-load';

type Status = 'in_review' | 'published' | 'rejected' | 'unpublished' | 'processing' | 'taken_down';
interface Item {
  id: string;
  status: Status;
  type: string;
  source: string;
  url: string;
  embedUrl: string | null;
  thumbnailUrl: string | null;
  title: string | null;
  text: string | null;
  language: string | null;
  hashtags: string[];
  publishedAt: string | null;
  createdAt: string;
  quality: number | null;
  mergedInto: string | null;
  place: { id: string; name: string; type: string; confidence: number | null; method: string | null } | null;
  author: { handle: string; displayName: string | null; profileUrl: string | null; followers: number | null } | null;
  enrichment: { category: string | null; sentiment: number | null; summaries: Partial<Record<SummaryLanguage, string>>; topics: string[]; language: string | null; model: string | null; edited: boolean } | null;
  sources: { source: string; url: string }[];
  engagement: { views: number | null; likes: number | null; comments: number | null; shares: number | null } | null;
}
interface Queue {
  items: Item[];
  total: number;
  counts: Partial<Record<Status, number>>;
}
interface Place {
  id: string;
  name: string;
}
interface Similar {
  id: string;
  title: string | null;
  source: string;
  url: string;
  status: Status;
  distance: number;
}

const TABS: { status: Status; label: string }[] = [
  { status: 'in_review', label: 'Waiting' },
  { status: 'published', label: 'Published' },
  { status: 'rejected', label: 'Rejected' },
  { status: 'unpublished', label: 'Unpublished' },
];
const LANGUAGE: Record<SummaryLanguage, string> = { sq: 'Albanian', en: 'English', it: 'Italian', de: 'German' };
const PAGE = 30;

function sentimentLabel(value: number | null): string {
  if (value === null) return '–';
  return value > 0.25 ? 'Positive' : value < -0.25 ? 'Negative' : 'Neutral';
}

/** The platform's own player or thumbnail. Nothing is copied to our servers. */
function Preview({ item }: { item: Item }) {
  const embed = safeEmbedUrl(item.embedUrl);
  const thumbnail = safeUrl(item.thumbnailUrl);
  const link = safeUrl(item.url);
  if (embed) {
    return (
      <div className="aspect-video w-full overflow-hidden rounded-md bg-black">
        <iframe key={embed} src={embed} title={item.title ?? 'Video preview'} className="h-full w-full" loading="lazy" referrerPolicy="strict-origin-when-cross-origin" sandbox="allow-scripts allow-same-origin allow-presentation" allow="encrypted-media; picture-in-picture" allowFullScreen />
      </div>
    );
  }
  if (thumbnail) {
    return (
      <a href={link} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-md border border-line bg-canvas">
        {/* A hot link to the platform's thumbnail, on purpose: we store links, never copies. */}
        <img src={thumbnail} alt="" className="max-h-80 w-full object-contain" loading="lazy" referrerPolicy="no-referrer" />
      </a>
    );
  }
  return (
    <div className="rounded-md border border-dashed border-line bg-canvas p-6 text-center text-sm text-muted">
      No preview for this {item.type}.{' '}
      {link ? (
        <a href={link} target="_blank" rel="noopener noreferrer" className="text-accent underline">
          Open the original
        </a>
      ) : null}
    </div>
  );
}

function EditDialog({ item, onClose, onSaved }: { item: Item | undefined; onClose: () => void; onSaved: (next: Item) => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!item) return;
    const form = new FormData(event.currentTarget);
    const body: { title?: string | null; category?: Category; summaries?: Partial<Record<SummaryLanguage, string>> } = {};
    const title = String(form.get('title') ?? '').trim();
    if (title !== (item.title ?? '')) body.title = title || null;
    const category = String(form.get('category') ?? '');
    if (category && category !== item.enrichment?.category) body.category = category as Category;
    const summaries: Partial<Record<SummaryLanguage, string>> = {};
    for (const language of SUMMARY_LANGUAGES) {
      const value = String(form.get(`summary.${language}`) ?? '').trim();
      if (value !== (item.enrichment?.summaries[language] ?? '')) summaries[language] = value;
    }
    if (Object.keys(summaries).length) body.summaries = summaries;
    if (Object.keys(body).length === 0) return onClose();
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api<Item>(`content/${item.id}`, { method: 'PATCH', body }));
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={item !== undefined} onClose={onClose} title="Edit item" wide>
      {item ? (
        <form onSubmit={submit} className="space-y-3">
          <Field label="Title">
            <Input name="title" defaultValue={item.title ?? ''} maxLength={500} autoFocus />
          </Field>
          <Field label="Category">
            <Select name="category" defaultValue={item.enrichment?.category ?? ''}>
              <option value="">Not set</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          </Field>
          {SUMMARY_LANGUAGES.map((language) => (
            <Field key={language} label={`Summary · ${LANGUAGE[language]}`}>
              <Textarea name={`summary.${language}`} rows={2} lang={language} defaultValue={item.enrichment?.summaries[language] ?? ''} maxLength={2000} />
            </Field>
          ))}
          <p className="text-xs text-muted">Your text replaces the machine's. Empty a summary to go back to the machine's version.</p>
          {error ? <Notice tone="bad">{error}</Notice> : null}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              Save
            </Button>
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}

function PlaceDialog({ item, places, onClose, onSaved }: { item: Item | undefined; places: Place[]; onClose: () => void; onSaved: (next: Item) => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!item) return;
    const placeId = String(new FormData(event.currentTarget).get('placeId') ?? '') || null;
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api<Item>(`content/${item.id}/place`, { method: 'POST', body: { placeId } }));
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={item !== undefined} onClose={onClose} title="Change place">
      {item ? (
        <form onSubmit={submit} className="space-y-3">
          <Field label="Place" hint={item.place ? `Now: ${item.place.name}, found by ${item.place.method ?? 'unknown'} (${percent(item.place.confidence)} sure).` : 'No place was found for this item.'}>
            <Select name="placeId" defaultValue={item.place?.id ?? ''} autoFocus>
              <option value="">No place</option>
              {places.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
          {error ? <Notice tone="bad">{error}</Notice> : null}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              Save
            </Button>
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}

function MergeDialog({ item, onClose, onMerged }: { item: Item | undefined; onClose: () => void; onMerged: () => void }) {
  const similar = useLoad<{ items: Similar[] }>(item ? `content/${item.id}/similar` : null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function merge(intoId: string) {
    if (!item) return;
    setBusy(true);
    setError(undefined);
    try {
      await api(`content/${item.id}/merge`, { method: 'POST', body: { intoId } });
      onMerged();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  const candidates = similar.data?.items ?? [];
  return (
    <Dialog open={item !== undefined} onClose={onClose} title="Merge into a duplicate" wide>
      {item ? (
        <div className="space-y-3">
          <p className="text-sm text-muted">This item is rejected and its link is added to the item you keep, so the same post is recognised if it is collected again.</p>
          {similar.error ? <Notice tone="bad">{similar.error}</Notice> : null}
          {similar.loading ? (
            <p className="text-sm text-muted">Looking for similar items…</p>
          ) : candidates.length === 0 ? (
            <Notice>No similar item was found. If you know the duplicate, paste its id below.</Notice>
          ) : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {candidates.map((c) => (
                <li key={c.id} className="flex items-center gap-3 p-2.5 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{c.title ?? '(no title)'}</p>
                    <p className="text-xs text-muted">
                      {c.source} · {c.status.replace('_', ' ')} · {c.distance <= 8 ? 'very similar text' : 'similar text'}
                    </p>
                  </div>
                  <Button size="sm" onClick={() => merge(c.id)} disabled={busy}>
                    Keep this one
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const id = String(new FormData(e.currentTarget).get('intoId') ?? '').trim();
              if (id) void merge(id);
            }}
          >
            <div className="flex-1">
              <Field label="Or the id of the item to keep">
                <Input name="intoId" placeholder="00000000-0000-0000-0000-000000000000" pattern="[0-9a-fA-F-]{36}" />
              </Field>
            </div>
            <Button type="submit" disabled={busy}>
              Merge
            </Button>
          </form>
          {error ? <Notice tone="bad">{error}</Notice> : null}
        </div>
      ) : null}
    </Dialog>
  );
}

export default function ReviewPage() {
  const user = useUser();
  const moderate = user.can('content:moderate');
  const [status, setStatus] = useState<Status>('in_review');
  const [noPlace, setNoPlace] = useState(false);
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [selectedId, setSelectedId] = useState<string>();
  const [language, setLanguage] = useState<SummaryLanguage>('en');
  const [dialog, setDialog] = useState<'edit' | 'place' | 'merge'>();
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string }>();

  const path = useMemo(() => {
    const params = new URLSearchParams({ status, limit: String(limit) });
    if (noPlace) params.set('noPlace', 'true');
    if (q.trim()) params.set('q', q.trim());
    return `content?${params.toString()}`;
  }, [status, noPlace, q, limit]);
  const { data, error, loading, reload, setData } = useLoad<Queue>(path);
  const places = useLoad<{ items: Place[] }>('places');

  const items = useMemo(() => data?.items ?? [], [data]);
  const index = Math.max(0, items.findIndex((i) => i.id === selectedId));
  const item: Item | undefined = items[index];

  const move = useCallback(
    (step: number) => {
      const next = items[Math.min(items.length - 1, Math.max(0, index + step))];
      if (next) setSelectedId(next.id);
    },
    [items, index],
  );

  /** Put a changed item back in the list without reloading it. */
  const replace = useCallback(
    (next: Item) => {
      if (data) setData({ ...data, items: data.items.map((i) => (i.id === next.id ? next : i)) });
    },
    [data, setData],
  );

  const decide = useCallback(
    async (action: 'approve' | 'reject' | 'unpublish') => {
      if (!item || busy || !moderate) return;
      setBusy(true);
      setMessage(undefined);
      try {
        await api(`content/${item.id}/${action}`, { method: 'POST', body: {} });
        // The item leaves this list: select the one that takes its place.
        const neighbour = items[index + 1] ?? items[index - 1];
        setSelectedId(neighbour?.id);
        setMessage({ tone: 'good', text: `${action === 'approve' ? 'Published' : action === 'reject' ? 'Rejected' : 'Unpublished'}: ${item.title ?? item.url}` });
        await reload();
      } catch (err) {
        setMessage({ tone: 'bad', text: errorText(err) });
      } finally {
        setBusy(false);
      }
    },
    [item, busy, moderate, items, index, reload],
  );

  const run = useCallback(
    (command: ReviewCommand) => {
      if (command === 'help') return setHelp((v) => !v);
      if (command === 'next') return move(1);
      if (command === 'previous') return move(-1);
      if (!item) return;
      if (command === 'open') {
        const link = safeUrl(item.url);
        if (link) window.open(link, '_blank', 'noopener,noreferrer');
        return;
      }
      if (!moderate) return;
      if (command === 'approve' && item.status !== 'published') return void decide('approve');
      if (command === 'reject' && (item.status === 'in_review' || item.status === 'unpublished')) return void decide('reject');
      if (command === 'edit') return setDialog('edit');
      if (command === 'place') return setDialog('place');
      if (command === 'merge' && item.status !== 'published') return setDialog('merge');
    },
    [item, moderate, move, decide],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = commandFor({ key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, target: event.target as HTMLElement | null }, dialog !== undefined);
      if (!command) return;
      event.preventDefault();
      run(command);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [run, dialog]);

  const summary = item?.enrichment?.summaries[language];
  const sourceLink = item ? safeUrl(item.url) : undefined;
  const authorLink = item ? safeUrl(item.author?.profileUrl) : undefined;

  return (
    <>
      <PageHeader
        title="Review queue"
        description="Nothing reaches the website until a person approves it. Best items first."
        actions={
          <Button size="sm" variant="ghost" onClick={() => setHelp((v) => !v)} aria-expanded={help}>
            Keyboard shortcuts <kbd>?</kbd>
          </Button>
        }
      />

      {help ? (
        <Card className="mb-4 p-4">
          <ul className="grid grid-cols-1 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {SHORTCUTS.map((s) => (
              <li key={s.key} className="flex items-center gap-2">
                <kbd>{s.key.toUpperCase()}</kbd> <span>{s.label}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">The arrow keys also move between items. Shortcuts pause while you type in a field.</p>
        </Card>
      ) : null}

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div role="tablist" aria-label="Status" className="flex rounded-md border border-line bg-surface p-0.5">
          {TABS.map((tab) => (
            <button
              key={tab.status}
              role="tab"
              type="button"
              aria-selected={status === tab.status}
              onClick={() => {
                setStatus(tab.status);
                setSelectedId(undefined);
                setLimit(PAGE);
                setMessage(undefined);
              }}
              className={cn('rounded px-3 py-1.5 text-sm', status === tab.status ? 'bg-accent font-medium text-white' : 'text-muted hover:text-ink')}
            >
              {tab.label} <span className="tabular-nums opacity-80">{data?.counts[tab.status] ?? 0}</span>
            </button>
          ))}
        </div>
        <div className="w-56">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search title and text…" aria-label="Search" />
        </div>
        <label className="flex h-9 items-center gap-2 text-sm">
          <input type="checkbox" checked={noPlace} onChange={(e) => setNoPlace(e.target.checked)} className="h-4 w-4 accent-[var(--color-accent)]" />
          Without a place
        </label>
      </div>

      {message ? (
        <Notice tone={message.tone} className="mb-4">
          {message.text}
        </Notice>
      ) : null}
      {error ? (
        <Notice tone="bad" className="mb-4">
          {error}
        </Notice>
      ) : null}

      {!data && loading ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : !item ? (
        <Empty title={status === 'in_review' ? 'Nothing is waiting for review' : 'Nothing here'}>{status === 'in_review' && !q && !noPlace ? 'New items appear here after a collection run has been processed.' : 'Try another tab or clear the filters.'}</Empty>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
          <Card className="max-h-[75vh] overflow-auto">
            <ul aria-label="Items">
              {items.map((i, n) => (
                <li key={i.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(i.id)}
                    aria-current={n === index ? 'true' : undefined}
                    className={cn('block w-full border-b border-line px-3 py-2.5 text-left', n === index ? 'bg-cyan-50' : 'hover:bg-canvas')}
                  >
                    <p className="line-clamp-2 text-sm font-medium">{i.title ?? i.text?.slice(0, 80) ?? '(no title)'}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted">
                      <span>{i.source}</span>
                      <span>{i.place?.name ?? 'no place'}</span>
                      <span className="tabular-nums">quality {percent(i.quality)}</span>
                    </p>
                  </button>
                </li>
              ))}
            </ul>
            {data && items.length < data.total ? (
              <div className="p-2">
                <Button size="sm" className="w-full" onClick={() => setLimit((v) => Math.min(100, v + PAGE))} disabled={loading || limit >= 100}>
                  {limit >= 100 ? `Showing the first 100 of ${data.total}` : `Show more (${items.length} of ${data.total})`}
                </Button>
              </div>
            ) : null}
          </Card>

          <Card className="p-4">
            <div className="grid gap-4 xl:grid-cols-2">
              <div className="space-y-3">
                <Preview item={item} />
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                  {sourceLink ? (
                    <a href={sourceLink} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                      Open on {item.source}
                    </a>
                  ) : null}
                  {item.sources.length > 1 ? <span>Also seen on: {item.sources.slice(1).map((s) => s.source).join(', ')}</span> : null}
                  {item.publishedAt ? <span>Published {relativeTime(item.publishedAt)}</span> : null}
                  <span>Collected {relativeTime(item.createdAt)}</span>
                </div>
                {item.engagement ? (
                  <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
                    {(['views', 'likes', 'comments', 'shares'] as const).map((k) =>
                      item.engagement?.[k] === null || item.engagement?.[k] === undefined ? null : (
                        <div key={k} className="flex gap-1">
                          <dt className="text-muted">{k}</dt>
                          <dd className="font-medium tabular-nums">{compact(item.engagement[k])}</dd>
                        </div>
                      ),
                    )}
                  </dl>
                ) : null}
              </div>

              <div className="space-y-3">
                <div>
                  <h2 className="text-base font-semibold leading-snug">{item.title ?? '(no title)'}</h2>
                  <p className="mt-0.5 text-xs text-muted">
                    {item.author ? (
                      <>
                        by{' '}
                        {authorLink ? (
                          <a href={authorLink} target="_blank" rel="noopener noreferrer" className="underline">
                            {item.author.displayName ?? item.author.handle}
                          </a>
                        ) : (
                          (item.author.displayName ?? item.author.handle)
                        )}
                        {item.author.followers !== null ? ` · ${compact(item.author.followers)} followers` : ''}
                      </>
                    ) : (
                      'Author unknown'
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  <Badge tone="accent">{item.enrichment?.category ?? 'no category'}</Badge>
                  <Badge tone={item.enrichment?.sentiment === null || item.enrichment?.sentiment === undefined ? 'neutral' : item.enrichment.sentiment > 0.25 ? 'good' : item.enrichment.sentiment < -0.25 ? 'bad' : 'neutral'}>{sentimentLabel(item.enrichment?.sentiment ?? null)}</Badge>
                  <Badge>Quality {percent(item.quality)}</Badge>
                  {item.language ?? item.enrichment?.language ? <Badge>{(item.language ?? item.enrichment?.language ?? '').toUpperCase()}</Badge> : null}
                  {item.enrichment?.edited ? <Badge tone="warn">Edited by a moderator</Badge> : null}
                  {item.status !== 'in_review' ? <Badge tone={item.status === 'published' ? 'good' : 'neutral'}>{item.status.replace('_', ' ')}</Badge> : null}
                </div>

                <div className="rounded-md border border-line p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <p className="text-xs font-medium text-muted">Summary</p>
                    <div role="tablist" aria-label="Summary language" className="flex gap-1">
                      {SUMMARY_LANGUAGES.map((l) => (
                        <button key={l} type="button" role="tab" aria-selected={language === l} onClick={() => setLanguage(l)} className={cn('rounded px-1.5 py-0.5 text-xs uppercase', language === l ? 'bg-accent text-white' : 'text-muted hover:bg-canvas')}>
                          {l}
                        </button>
                      ))}
                    </div>
                  </div>
                  <p lang={language} className="text-sm leading-relaxed">
                    {summary || <span className="text-muted">No summary in {LANGUAGE[language]}.</span>}
                  </p>
                  {item.enrichment?.model === 'fake-deterministic' && !item.enrichment.edited ? <p className="mt-2 text-xs text-muted">Made by the free rule-based step: an excerpt, not a translation.</p> : null}
                </div>

                <div className="rounded-md border border-line p-3 text-sm">
                  <p className="mb-1 text-xs font-medium text-muted">Place</p>
                  {item.place ? (
                    <p>
                      <span className="font-medium">{item.place.name}</span> <span className="text-muted">({item.place.type})</span>
                      <span className="ml-2 text-xs text-muted">
                        {item.place.method === 'moderator' ? 'set by a moderator' : `found by ${item.place.method ?? 'unknown'}, ${percent(item.place.confidence)} sure`}
                      </span>
                    </p>
                  ) : (
                    <p className="text-warn">No place found. Set one before publishing if you can.</p>
                  )}
                </div>

                {item.text ? <p className="max-h-32 overflow-auto whitespace-pre-line text-sm text-muted">{item.text}</p> : null}
                {item.hashtags.length ? <p className="break-words text-xs text-muted">{item.hashtags.map((h) => `#${h}`).join(' ')}</p> : null}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-4">
              {moderate ? (
                <>
                  {item.status !== 'published' ? (
                    <Button variant="primary" onClick={() => decide('approve')} disabled={busy}>
                      Approve <kbd>A</kbd>
                    </Button>
                  ) : (
                    <Button onClick={() => decide('unpublish')} disabled={busy}>
                      Unpublish
                    </Button>
                  )}
                  {item.status === 'in_review' || item.status === 'unpublished' ? (
                    <Button variant="danger" onClick={() => decide('reject')} disabled={busy}>
                      Reject <kbd>R</kbd>
                    </Button>
                  ) : null}
                  <Button onClick={() => setDialog('edit')} disabled={busy}>
                    Edit <kbd>E</kbd>
                  </Button>
                  <Button onClick={() => setDialog('place')} disabled={busy}>
                    Change place <kbd>P</kbd>
                  </Button>
                  {item.status !== 'published' ? (
                    <Button onClick={() => setDialog('merge')} disabled={busy}>
                      Merge <kbd>M</kbd>
                    </Button>
                  ) : null}
                </>
              ) : (
                <p className="text-sm text-muted">Your role can read the queue but not decide.</p>
              )}
              <div className="ml-auto flex items-center gap-2 text-xs text-muted">
                <span className="tabular-nums">
                  {index + 1} of {data?.total ?? items.length}
                </span>
                <Button size="sm" onClick={() => move(-1)} disabled={index === 0} aria-label="Previous item">
                  <kbd>K</kbd>
                </Button>
                <Button size="sm" onClick={() => move(1)} disabled={index >= items.length - 1} aria-label="Next item">
                  <kbd>J</kbd>
                </Button>
              </div>
            </div>
          </Card>
        </div>
      )}

      <EditDialog key={`edit-${item?.id}`} item={dialog === 'edit' ? item : undefined} onClose={() => setDialog(undefined)} onSaved={replace} />
      <PlaceDialog key={`place-${item?.id}`} item={dialog === 'place' ? item : undefined} places={places.data?.items ?? []} onClose={() => setDialog(undefined)} onSaved={replace} />
      <MergeDialog
        key={`merge-${item?.id}`}
        item={dialog === 'merge' ? item : undefined}
        onClose={() => setDialog(undefined)}
        onMerged={() => {
          setMessage({ tone: 'good', text: 'Merged. The duplicate was rejected and its link was added to the kept item.' });
          setSelectedId(undefined);
          void reload();
        }}
      />
    </>
  );
}
