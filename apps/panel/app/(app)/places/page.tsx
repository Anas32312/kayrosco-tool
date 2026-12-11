'use client';

import { useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Dialog, Empty, Field, Input, Notice, PageHeader, Select } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { useLoad } from '@/lib/use-load';

interface Place {
  id: string;
  slug: string;
  names: { sq: string; en?: string; it?: string; de?: string };
  type: string;
  city: string | null;
  region: string | null;
  aliases: string[];
  googlePlaceId: string | null;
  googlePlaceIdCheckedAt: string | null;
  active: boolean;
  lat: number | null;
  lon: number | null;
  published: number;
  inReview: number;
}

interface Proposal {
  id: string;
  name: string;
  type: string;
  city: string | null;
  sourceUrl: string;
  suggestedSlug: string;
}
interface Relinked {
  checked: number;
  linked: number;
  changed: number;
}

const relinkedText = (r: Relinked) => (r.linked + r.changed === 0 ? '' : ` ${r.linked + r.changed} waiting ${r.linked + r.changed === 1 ? 'item was' : 'items were'} linked to a place.`);

const LANGS = [
  ['sq', 'Albanian'],
  ['en', 'English'],
  ['it', 'Italian'],
  ['de', 'German'],
] as const;

/** "" -> null; a number in range -> the number; anything else -> undefined (invalid). */
function coordinate(text: string, max: number): number | null | undefined {
  if (!text.trim()) return null;
  const value = Number(text.replace(',', '.'));
  return Number.isFinite(value) && Math.abs(value) <= max ? value : undefined;
}

function PlaceDialog({ place, creating, onClose, onSaved }: { place: Place | undefined; creating: boolean; onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const open = creating || !!place;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const text = (name: string) => String(f.get(name) ?? '').trim();
    const lat = coordinate(text('lat'), 90);
    const lon = coordinate(text('lon'), 180);
    if (lat === undefined || lon === undefined) return setError('Latitude must be between -90 and 90, longitude between -180 and 180.');
    if ((lat === null) !== (lon === null)) return setError('Give both latitude and longitude, or leave both empty.');
    const names: Record<string, string> = { sq: text('name-sq') };
    for (const [code] of LANGS) if (code !== 'sq' && text(`name-${code}`)) names[code] = text(`name-${code}`);
    const body = {
      names,
      type: text('type'),
      city: text('city') || null,
      region: text('region') || null,
      lat,
      lon,
      aliases: text('aliases').split(/[,\n]/).map((a) => a.trim()).filter(Boolean),
      googlePlaceId: text('googlePlaceId') || null,
    };
    setBusy(true);
    setError(undefined);
    try {
      if (place) await api(`places/${place.id}`, { method: 'PATCH', body });
      else await api('places', { method: 'POST', body: { slug: text('slug'), ...body } });
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title={place ? `Edit ${place.names.en ?? place.names.sq}` : 'Add a place'} wide>
      <form key={place?.id ?? 'new'} onSubmit={submit} className="space-y-3">
        {!place && (
          <Field label="Short name" hint="Lower-case letters, digits and hyphens. Websites use it in addresses, so it cannot be changed later.">
            <Input name="slug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" minLength={2} maxLength={80} placeholder="blue-eye" />
          </Field>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {LANGS.map(([code, label]) => (
            <Field key={code} label={`Name in ${label}${code === 'sq' ? '' : ' (optional)'}`}>
              <Input name={`name-${code}`} required={code === 'sq'} maxLength={200} defaultValue={place?.names[code] ?? ''} />
            </Field>
          ))}
          <Field label="Type" hint="city, village, beach, attraction…">
            <Input name="type" required minLength={2} maxLength={40} defaultValue={place?.type ?? ''} />
          </Field>
          <Field label="City (optional)">
            <Input name="city" maxLength={120} defaultValue={place?.city ?? ''} />
          </Field>
          <Field label="Region (optional)">
            <Input name="region" maxLength={120} defaultValue={place?.region ?? ''} />
          </Field>
          <span />
          <Field label="Latitude (optional)">
            <Input name="lat" inputMode="decimal" defaultValue={place?.lat ?? ''} placeholder="39.7689" />
          </Field>
          <Field label="Longitude (optional)">
            <Input name="lon" inputMode="decimal" defaultValue={place?.lon ?? ''} placeholder="20.0003" />
          </Field>
        </div>
        <Field label="Other spellings and hashtags" hint="Separated by commas. Used to recognise the place in collected content.">
          <Input name="aliases" defaultValue={place?.aliases.join(', ') ?? ''} placeholder="ksamili, ksamilbeach" />
        </Field>
        <Field label="Google place ID (optional)" hint="Google's own identifier for this place. Only the ID is stored; it is re-checked with Google once a year when the Google source is switched on.">
          <Input name="googlePlaceId" defaultValue={place?.googlePlaceId ?? ''} placeholder="ChIJ…" autoComplete="off" spellCheck={false} />
        </Field>
        {error && <Notice tone="bad">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>{place ? 'Save' : 'Add place'}</Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Accept a proposal as a new place, or say it is one the catalogue already has. */
function ProposalDialog({ proposal, places, onClose, onDone }: { proposal: Proposal | undefined; places: Place[]; onClose: () => void; onDone: (text: string) => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [same, setSame] = useState('');

  async function run(work: () => Promise<string>) {
    setBusy(true);
    setError(undefined);
    try {
      onDone(await work());
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!proposal) return;
    const f = new FormData(event.currentTarget);
    const text = (name: string) => String(f.get(name) ?? '').trim();
    const names: Record<string, string> = { sq: text('name-sq') };
    for (const [code] of LANGS) if (code !== 'sq' && text(`name-${code}`)) names[code] = text(`name-${code}`);
    void run(async () => {
      const res = await api<{ relinked: Relinked }>(`places/proposals/${proposal.id}/accept`, { method: 'POST', body: { slug: text('slug'), names, type: text('type'), city: text('city') || null, region: text('region') || null } });
      return `${names.sq} is now a place.${relinkedText(res.relinked)}`;
    });
  }

  return (
    <Dialog open={!!proposal} onClose={onClose} title={proposal ? `Proposed place: ${proposal.name}` : 'Proposed place'} wide>
      {proposal && (
        <div key={proposal.id} className="space-y-4">
          <p className="text-sm text-muted">
            Found on{' '}
            <a className="underline" href={proposal.sourceUrl} target="_blank" rel="noreferrer noopener">
              {proposal.sourceUrl}
            </a>
          </p>
          <form onSubmit={accept} className="space-y-3">
            <Field label="Short name" hint="Lower-case letters, digits and hyphens. Websites use it in addresses, so it cannot be changed later.">
              <Input name="slug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" minLength={2} maxLength={80} defaultValue={proposal.suggestedSlug} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              {LANGS.map(([code, label]) => (
                <Field key={code} label={`Name in ${label}${code === 'sq' ? '' : ' (optional)'}`}>
                  <Input name={`name-${code}`} required={code === 'sq'} maxLength={200} defaultValue={code === 'sq' ? proposal.name : ''} />
                </Field>
              ))}
              <Field label="Type" hint="city, village, beach, attraction…">
                <Input name="type" required minLength={2} maxLength={40} defaultValue={proposal.type} />
              </Field>
              <Field label="City (optional)">
                <Input name="city" maxLength={120} defaultValue={proposal.city ?? ''} />
              </Field>
              <Field label="Region (optional)">
                <Input name="region" maxLength={120} />
              </Field>
            </div>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" disabled={busy}>Add as a new place</Button>
            </div>
          </form>
          <div className="space-y-2 border-t border-line pt-3">
            <Field label="Or: it is a place we already have" hint="Its name is kept as another spelling of that place, and its page is linked there.">
              <Select aria-label="Existing place" value={same} onChange={(e) => setSame(e.target.value)}>
                <option value="">Choose a place</option>
                {places.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.names.en ?? p.names.sq}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex justify-end">
              <Button
                disabled={busy || !same}
                onClick={() =>
                  void run(async () => {
                    const res = await api<{ relinked: Relinked }>(`places/proposals/${proposal.id}/merge`, { method: 'POST', body: { placeId: same } });
                    return `${proposal.name} is now another name for ${places.find((p) => p.id === same)?.names.sq ?? 'that place'}.${relinkedText(res.relinked)}`;
                  })
                }
              >
                Same place
              </Button>
            </div>
          </div>
          {error && <Notice tone="bad">{error}</Notice>}
        </div>
      )}
    </Dialog>
  );
}

export default function PlacesPage() {
  const user = useUser();
  const allowed = user.can('places:manage');
  const { data, error, reload } = useLoad<{ items: Place[] }>(allowed ? 'places/manage' : null);
  const [editing, setEditing] = useState<Place>();
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [q, setQ] = useState('');
  const proposals = useLoad<{ items: Proposal[] }>(allowed ? 'places/proposals' : null);
  const [deciding, setDeciding] = useState<Proposal>();
  const [done, setDone] = useState<string>();

  if (!allowed) return <Notice tone="warn">Your role cannot manage places.</Notice>;

  async function setActive(place: Place, active: boolean) {
    if (!active && !window.confirm(`Hide ${place.names.en ?? place.names.sq}? New content will no longer be linked to it and websites will not list it.`)) return;
    setFailure(undefined);
    try {
      await api(`places/${place.id}`, { method: 'PATCH', body: { active } });
      await reload();
    } catch (err) {
      setFailure(errorText(err));
    }
  }

  async function reject(proposal: Proposal) {
    if (!window.confirm(`Not a place: ${proposal.name}? Its page will not be proposed again.`)) return;
    setFailure(undefined);
    setDone(undefined);
    try {
      await api(`places/proposals/${proposal.id}/reject`, { method: 'POST' });
      await proposals.reload();
    } catch (err) {
      setFailure(errorText(err));
    }
  }

  async function recheck() {
    setFailure(undefined);
    setDone(undefined);
    try {
      const res = await api<Relinked>('places/relink', { method: 'POST' });
      setDone(`Checked ${res.checked} waiting ${res.checked === 1 ? 'item' : 'items'}.${relinkedText(res) || ' No link changed.'}`);
      await reload();
    } catch (err) {
      setFailure(errorText(err));
    }
  }

  const needle = q.trim().toLowerCase();
  const shown = data?.items.filter((p) => !needle || [p.slug, ...Object.values(p.names), ...p.aliases, p.city ?? '', p.region ?? ''].some((v) => v.toLowerCase().includes(needle)));

  return (
    <div className="space-y-4">
      <PageHeader title="Places" description="The places content is linked to. Names, other spellings and hashtags decide what the pipeline recognises." actions={<><Button onClick={() => void recheck()} title="Link the items waiting for review again, after places or spellings changed">Re-check links</Button><Button variant="primary" onClick={() => setCreating(true)}>Add place</Button></>} />
      {done && <Notice tone="good">{done}</Notice>}
      {(proposals.data?.items.length ?? 0) > 0 && (
        <Card className="space-y-3 p-4" role="region" aria-label="Proposed places">
          <div>
            <h2 className="font-medium">Proposed places ({proposals.data!.items.length})</h2>
            <p className="text-sm text-muted">Found in pages collected from site sections marked as describing places. Nothing is used until you decide.</p>
          </div>
          <ul className="divide-y divide-line">
            {proposals.data!.items.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-medium">{p.name}</span>
                <Badge>{p.type}</Badge>
                {p.city && <span className="text-sm text-muted">{p.city}</span>}
                <a className="text-xs text-muted underline" href={p.sourceUrl} target="_blank" rel="noreferrer noopener">source page</a>
                <span className="ml-auto flex gap-2">
                  <Button size="sm" variant="primary" onClick={() => setDeciding(p)} aria-label={`Decide on ${p.name}`}>Decide</Button>
                  <Button size="sm" variant="danger" onClick={() => void reject(p)} aria-label={`Reject ${p.name}`}>Not a place</Button>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {(failure ?? error) && <Notice tone="bad">{failure ?? error}</Notice>}
      <Input aria-label="Filter places" placeholder="Filter by name, spelling or region" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-sm" />
      {shown?.length === 0 && <Empty title="No places">{needle ? 'Nothing matches the filter.' : 'Add the first place.'}</Empty>}
      <div className="grid gap-3 md:grid-cols-2">
        {shown?.map((p) => (
          <Card key={p.id} className="space-y-2 p-4" role="group" aria-label={p.names.en ?? p.names.sq}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{p.names.en ?? p.names.sq}</span>
              {p.names.en && p.names.en !== p.names.sq && <span className="text-sm text-muted">{p.names.sq}</span>}
              <Badge>{p.type}</Badge>
              {!p.active && <Badge tone="warn">hidden</Badge>}
              {p.lat === null && <Badge tone="warn">no location</Badge>}
            </div>
            <p className="text-xs text-muted">
              <code>{p.slug}</code>
              {p.region ? ` · ${p.region}` : ''} · {p.published} published · {p.inReview} waiting
            </p>
            {p.aliases.length > 0 && <p className="text-xs text-muted">Also: {p.aliases.join(', ')}</p>}
            <div className="flex gap-2">
              <Button size="sm" onClick={() => setEditing(p)}>Edit</Button>
              <Button size="sm" variant={p.active ? 'danger' : 'secondary'} onClick={() => void setActive(p, !p.active)}>{p.active ? 'Hide' : 'Show again'}</Button>
            </div>
          </Card>
        ))}
      </div>
      <ProposalDialog proposal={deciding} places={data?.items.filter((p) => p.active) ?? []} onClose={() => setDeciding(undefined)} onDone={(text) => { setDone(text); void reload(); void proposals.reload(); }} />
      <PlaceDialog place={editing} creating={creating} onClose={() => { setEditing(undefined); setCreating(false); }} onSaved={() => void reload()} />
    </div>
  );
}
