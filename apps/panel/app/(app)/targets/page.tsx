'use client';

import { SOURCES, WATCH_TARGET_KINDS, type Source, type WatchTargetKind } from '@hub/core';
import { useMemo, useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Dialog, Empty, Field, Input, Notice, PageHeader, Select, Switch, Textarea } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

interface Target {
  id: string;
  kind: WatchTargetKind;
  source: Source;
  value: string;
  placeId: string | null;
  city: string | null;
  schedule: string | null;
  placesType: string | null;
  active: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  place: { id: string; slug: string; name: string } | null;
  lastRun: { status: string; startedAt: string; itemsFound: number; error: string | null } | null;
  note: string | null;
}
interface Place {
  id: string;
  slug: string;
  name: string;
}
interface ImportResult {
  rows: number;
  created: number;
  duplicates: number;
  errors: { line: number; message: string }[];
}

/** Sources a target can be added for today. The rest have no connector yet. */
const TARGET_SOURCES: Source[] = SOURCES.filter((s) => s !== 'open_data');
const SOURCE_LABEL: Record<Source, string> = { youtube: 'YouTube', google_places: 'Google Places', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook', x: 'X', web: 'Websites', open_data: 'Open data' };
const VALUE_HINT: Record<WatchTargetKind, string> = {
  keyword: 'Words to search for, such as "Albania travel".',
  hashtag: 'One word, with or without #, such as ksamil.',
  account: 'A channel or account handle.',
  place: 'No value: the place below is what is watched.',
  site: 'A full address: the site (its news feed is followed), or one of its sitemaps (one section of it).',
};
const PLACES_HINT = 'For a section such as a site\u2019s attractions or cities. Each page is then proposed as a new place on the Places screen, for you to accept. Leave empty for news and articles.';
const CSV_EXAMPLE = 'kind,source,value,city,place,schedule\nhashtag,youtube,ksamil,Ksamil,ksamil,\nkeyword,youtube,"Berat, old town",Berat,berat,1d\nsite,web,https://example.al/blog,,,';

function displayValue(t: Target): string {
  if (t.kind === 'hashtag') return `#${t.value}`;
  if (t.kind === 'account') return `@${t.value}`;
  if (t.kind === 'place') return t.place?.name ?? 'Place';
  return t.value;
}

function AddDialog({ open, onClose, places, onAdded }: { open: boolean; onClose: () => void; places: Place[]; onAdded: () => void }) {
  const [kind, setKind] = useState<WatchTargetKind>('hashtag');
  const [source, setSource] = useState<Source>('youtube');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  // A site is always collected by the web connectors, and they collect nothing else.
  const effectiveSource: Source = kind === 'site' ? 'web' : source === 'web' ? 'youtube' : source;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    try {
      await api('targets', {
        method: 'POST',
        body: {
          kind,
          source: effectiveSource,
          ...(kind !== 'place' && { value: String(form.get('value') ?? '') }),
          placeId: String(form.get('placeId') ?? '') || null,
          city: String(form.get('city') ?? '') || null,
          schedule: String(form.get('schedule') ?? '') || null,
          ...(kind === 'site' && { placesType: String(form.get('placesType') ?? '').trim() || null }),
        },
      });
      onAdded();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title="Add a watch target">
      <form onSubmit={submit} className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Kind">
            <Select value={kind} onChange={(e) => setKind(e.target.value as WatchTargetKind)}>
              {WATCH_TARGET_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Source">
            <Select value={effectiveSource} onChange={(e) => setSource(e.target.value as Source)} disabled={kind === 'site'}>
              {TARGET_SOURCES.filter((s) => (kind === 'site' ? s === 'web' : s !== 'web')).map((s) => (
                <option key={s} value={s}>
                  {SOURCE_LABEL[s]}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {kind !== 'place' ? (
          <Field label="Value" hint={VALUE_HINT[kind]}>
            <Input name="value" required maxLength={300} autoFocus />
          </Field>
        ) : null}
        <Field label={kind === 'place' ? 'Place' : 'Place (optional)'} hint={kind === 'place' ? undefined : 'Items found by this target are linked to it when their own text names no place.'}>
          <Select name="placeId" required={kind === 'place'} defaultValue="">
            <option value="">{kind === 'place' ? 'Choose a place' : 'No place'}</option>
            {places.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        {kind === 'site' ? (
          <Field label="Each page describes one place, of type (optional)" hint={PLACES_HINT}>
            <Input name="placesType" maxLength={40} placeholder="attraction" />
          </Field>
        ) : null}
        <div className="grid grid-cols-2 gap-3">
          <Field label="City (optional)" hint="Used for per-city frequency.">
            <Input name="city" maxLength={120} />
          </Field>
          <Field label="Own schedule (optional)" hint="Such as 30m, 6h or 3d.">
            <Input name="schedule" maxLength={10} placeholder="default" />
          </Field>
        </div>
        {error ? <Notice tone="bad">{error}</Notice> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? 'Adding…' : 'Add target'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ImportDialog({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: () => void }) {
  const [csv, setCsv] = useState('');
  const [result, setResult] = useState<ImportResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const res = await api<ImportResult>('targets/import', { method: 'POST', body: { csv } });
      setResult(res);
      if (res.created > 0) onImported();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title="Import targets from CSV" wide>
      <div className="space-y-3">
        <p className="text-sm text-muted">
          The first row names the columns: <code className="text-ink">kind, source, value, city, place, schedule</code>. Only kind and source are always needed; place is a place slug such as <code className="text-ink">ksamil</code>. Up to 1,000 rows.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="file"
            accept=".csv,text/csv,text/plain"
            aria-label="CSV file"
            className="text-sm file:mr-3 file:rounded-md file:border file:border-line file:bg-surface file:px-3 file:py-1.5 file:text-sm"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) setCsv(await file.text());
            }}
          />
          <Button size="sm" variant="ghost" onClick={() => setCsv(CSV_EXAMPLE)}>
            Use an example
          </Button>
        </div>
        <Textarea aria-label="CSV text" rows={8} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={CSV_EXAMPLE} className="font-mono text-xs" spellCheck={false} />
        {error ? <Notice tone="bad">{error}</Notice> : null}
        {result ? (
          <Notice tone={result.errors.length ? 'warn' : 'good'}>
            <p>
              {result.rows} rows read: <strong>{result.created} added</strong>, {result.duplicates} already existed, {result.errors.length} refused.
            </p>
            {result.errors.length ? (
              <ul className="mt-2 max-h-40 list-disc space-y-0.5 overflow-auto pl-5 text-xs">
                {result.errors.map((e) => (
                  <li key={e.line}>
                    Line {e.line}: {e.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </Notice>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={run} disabled={busy || !csv.trim()}>
            {busy ? 'Importing…' : 'Import'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export default function TargetsPage() {
  const user = useUser();
  const manage = user.can('targets:manage');
  const [source, setSource] = useState('');
  const [kind, setKind] = useState('');
  const [state, setState] = useState('');
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [marking, setMarking] = useState<Target>();
  const [message, setMessage] = useState<{ tone: 'good' | 'bad' | 'warn'; text: string }>();
  const [busyId, setBusyId] = useState<string>();

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (source) params.set('source', source);
    if (kind) params.set('kind', kind);
    if (state) params.set('active', state);
    if (q.trim()) params.set('q', q.trim());
    const text = params.toString();
    return text ? `targets?${text}` : 'targets';
  }, [source, kind, state, q]);
  const { data, error, loading, reload } = useLoad<{ items: Target[] }>(query);
  const places = useLoad<{ items: Place[] }>('places');

  async function act(id: string, run: () => Promise<{ tone: 'good' | 'bad' | 'warn'; text: string } | void>) {
    setBusyId(id);
    setMessage(undefined);
    try {
      const result = await run();
      if (result) setMessage(result);
      await reload();
    } catch (err) {
      setMessage({ tone: 'bad', text: errorText(err) });
    } finally {
      setBusyId(undefined);
    }
  }

  const items = data?.items ?? [];
  return (
    <>
      <PageHeader
        title="Watch targets"
        description="What is collected: keywords, hashtags, accounts, places and sites, per source and per city."
        actions={
          manage ? (
            <>
              <Button onClick={() => setImporting(true)}>Import CSV</Button>
              <Button variant="primary" onClick={() => setAdding(true)}>
                Add target
              </Button>
            </>
          ) : undefined
        }
      />

      <Card className="mb-4 grid grid-cols-2 gap-3 p-3 md:grid-cols-4">
        <Field label="Source">
          <Select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">All sources</option>
            {TARGET_SOURCES.map((s) => (
              <option key={s} value={s}>
                {SOURCE_LABEL[s]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Kind">
          <Select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All kinds</option>
            {WATCH_TARGET_KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="State">
          <Select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">Active and paused</option>
            <option value="true">Active</option>
            <option value="false">Paused</option>
          </Select>
        </Field>
        <Field label="Search">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Value contains…" />
        </Field>
      </Card>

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
      ) : items.length === 0 ? (
        <Empty title={source || kind || state || q ? 'No target matches these filters' : 'No watch targets yet'}>{manage ? 'Add one, or import a list from a CSV file.' : 'Someone with the admin role can add them.'}</Empty>
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="border-b border-line text-xs text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Target</th>
                <th className="px-3 py-2 font-medium">Source</th>
                <th className="px-3 py-2 font-medium">Place · city</th>
                <th className="px-3 py-2 font-medium">Schedule</th>
                <th className="px-3 py-2 font-medium">Last run</th>
                <th className="px-3 py-2 font-medium">Next run</th>
                <th className="px-3 py-2 font-medium">Active</th>
                {manage ? <th className="px-3 py-2" /> : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {items.map((t) => (
                <tr key={t.id} className={t.active ? undefined : 'text-muted'}>
                  <td className="max-w-xs px-3 py-2">
                    <div className="truncate font-medium" title={displayValue(t)}>
                      {displayValue(t)}
                    </div>
                    <div className="text-xs text-muted">{t.kind}{t.placesType ? ` · its pages are proposed as places (${t.placesType})` : ''}</div>
                    {t.note ? <div className="mt-1 text-xs text-warn">{t.note}</div> : null}
                  </td>
                  <td className="px-3 py-2">{SOURCE_LABEL[t.source]}</td>
                  <td className="px-3 py-2">{[t.kind === 'place' ? null : t.place?.name, t.city].filter(Boolean).join(' · ') || '–'}</td>
                  <td className="px-3 py-2">{t.schedule ?? <span className="text-muted">default</span>}</td>
                  <td className="px-3 py-2">
                    {t.lastRun ? (
                      <div className="flex flex-col items-start gap-0.5">
                        <Badge tone={t.lastRun.status === 'succeeded' ? 'good' : t.lastRun.status === 'failed' ? 'bad' : 'neutral'}>
                          {t.lastRun.status === 'succeeded' ? `${t.lastRun.itemsFound} items` : t.lastRun.status}
                        </Badge>
                        <span className="text-xs text-muted" title={t.lastRun.error ?? undefined}>
                          {relativeTime(t.lastRun.startedAt)}
                        </span>
                      </div>
                    ) : (
                      <span className="text-muted">never</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs">{!t.active ? 'paused' : t.nextRunAt ? relativeTime(t.nextRunAt) : 'due now'}</td>
                  <td className="px-3 py-2">
                    <Switch
                      checked={t.active}
                      disabled={!manage || busyId === t.id}
                      label={`${t.active ? 'Pause' : 'Resume'} ${displayValue(t)}`}
                      onChange={(next) => act(t.id, () => api(`targets/${t.id}`, { method: 'PATCH', body: { active: next } }).then(() => undefined))}
                    />
                  </td>
                  {manage ? (
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <Button
                        size="sm"
                        disabled={busyId === t.id}
                        onClick={() =>
                          act(t.id, async () => {
                            const res = await api<{ queued: boolean; note: string | null }>(`targets/${t.id}/run`, { method: 'POST' });
                            if (res.note) return { tone: 'warn' as const, text: `Queued ${displayValue(t)}, but it will not collect. ${res.note}.` };
                            return { tone: 'good' as const, text: res.queued ? `Queued ${displayValue(t)} to run now. Results appear after the worker has processed it.` : `${displayValue(t)} was already queued a moment ago.` };
                          })
                        }
                      >
                        Run now
                      </Button>{' '}
                      {t.kind === 'site' ? (
                        <>
                          <Button size="sm" disabled={busyId === t.id} onClick={() => setMarking(t)}>
                            Place pages
                          </Button>{' '}
                        </>
                      ) : null}
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busyId === t.id}
                        onClick={() => {
                          if (window.confirm(`Delete the target ${displayValue(t)}? Its run history goes with it; collected content stays.`)) {
                            void act(t.id, () => api(`targets/${t.id}`, { method: 'DELETE' }).then(() => ({ tone: 'good' as const, text: `Deleted ${displayValue(t)}.` })));
                          }
                        }}
                      >
                        Delete
                      </Button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {data ? <p className="mt-2 text-xs text-muted">{items.length} targets</p> : null}

      <Dialog open={!!marking} onClose={() => setMarking(undefined)} title="Pages that describe places">
        <form
          key={marking?.id ?? 'none'}
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const target = marking;
            if (!target) return;
            const placesType = String(new FormData(event.currentTarget).get('placesType') ?? '').trim() || null;
            setMarking(undefined);
            void act(target.id, async () => {
              const res = await api<{ proposed: number }>(`targets/${target.id}`, { method: 'PATCH', body: { placesType } });
              if (!placesType) return { tone: 'good' as const, text: `${displayValue(target)} is followed as ordinary articles again.` };
              return { tone: 'good' as const, text: `Pages of ${displayValue(target)} are now proposed as places. ${res.proposed} proposed from what was already collected; see the Places screen.` };
            });
          }}
        >
          <Field label="Each page describes one place, of type" hint={PLACES_HINT}>
            <Input name="placesType" maxLength={40} placeholder="attraction" defaultValue={marking?.placesType ?? ''} autoFocus />
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button onClick={() => setMarking(undefined)}>Cancel</Button>
            <Button type="submit" variant="primary">Save</Button>
          </div>
        </form>
      </Dialog>
      <AddDialog open={adding} onClose={() => setAdding(false)} places={places.data?.items ?? []} onAdded={() => void reload()} />
      <ImportDialog open={importing} onClose={() => setImporting(false)} onImported={() => void reload()} />
    </>
  );
}
