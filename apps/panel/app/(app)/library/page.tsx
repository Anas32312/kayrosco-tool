'use client';

import { useMemo, useState } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Empty, Input, Notice, PageHeader, Select } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { compact, relativeTime, safeUrl } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

type Status = 'published' | 'in_review' | 'unpublished' | 'rejected' | 'processing' | 'taken_down';
interface Item {
  id: string;
  status: Status;
  type: string;
  source: string;
  url: string;
  title: string | null;
  publishedAt: string | null;
  createdAt: string;
  place: { id: string; name: string } | null;
  author: { handle: string; displayName: string | null } | null;
  enrichment: { category: string | null } | null;
  engagement: { views: number | null; likes: number | null } | null;
}
interface Page {
  items: Item[];
  total: number;
  counts: Partial<Record<Status, number>>;
}

const STATUSES: { value: Status; label: string }[] = [
  { value: 'published', label: 'Published' },
  { value: 'in_review', label: 'Waiting for review' },
  { value: 'unpublished', label: 'Unpublished' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'processing', label: 'Still processing' },
  { value: 'taken_down', label: 'Taken down' },
];
const SOURCES = ['youtube', 'tiktok', 'instagram', 'facebook', 'x', 'web', 'google_places', 'open_data'];
const TONE = { published: 'good', in_review: 'accent', unpublished: 'neutral', rejected: 'neutral', processing: 'neutral', taken_down: 'bad' } as const;
const PAGE = 50;

export default function LibraryPage() {
  const user = useUser();
  const [status, setStatus] = useState<Status>('published');
  const [source, setSource] = useState('');
  const [placeId, setPlaceId] = useState('');
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string }>();

  const path = useMemo(() => {
    const params = new URLSearchParams({ status, limit: String(PAGE), offset: String(offset) });
    if (source) params.set('source', source);
    if (placeId) params.set('placeId', placeId);
    if (q) params.set('q', q);
    return `content?${params.toString()}`;
  }, [status, source, placeId, q, offset]);
  const { data, error, loading, reload } = useLoad<Page>(path);
  const places = useLoad<{ items: { id: string; name: string }[] }>('places');

  function filter<T>(set: (value: T) => void) {
    return (value: T) => {
      set(value);
      setOffset(0);
    };
  }

  async function act(item: Item, action: 'unpublish' | 'approve') {
    if (action === 'unpublish' && !window.confirm('Unpublish this item? Websites stop showing it within minutes.')) return;
    setMessage(undefined);
    try {
      await api(`content/${item.id}/${action}`, { method: 'POST', body: {} });
      setMessage({ tone: 'good', text: action === 'unpublish' ? 'Unpublished.' : 'Published.' });
      await reload();
    } catch (err) {
      setMessage({ tone: 'bad', text: errorText(err) });
    }
  }

  const total = data?.total ?? 0;
  return (
    <div className="space-y-4">
      <PageHeader title="Content library" description="Everything that was collected, by state. Decisions on new items are made in the review queue." />
      <form
        role="search"
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          filter(setQ)(typed.trim());
        }}
      >
        <Select aria-label="State" value={status} onChange={(e) => filter(setStatus)(e.target.value as Status)} className="w-auto">
          {STATUSES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label} ({data?.counts[s.value] ?? 0})
            </option>
          ))}
        </Select>
        <Select aria-label="Source" value={source} onChange={(e) => filter(setSource)(e.target.value)} className="w-auto">
          <option value="">Every source</option>
          {SOURCES.map((s) => <option key={s}>{s}</option>)}
        </Select>
        <Select aria-label="Place" value={placeId} onChange={(e) => filter(setPlaceId)(e.target.value)} className="w-auto">
          <option value="">Every place</option>
          {places.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Input aria-label="Search title and text" placeholder="Search title and text" value={typed} onChange={(e) => setTyped(e.target.value)} className="w-56" />
        <Button type="submit">Search</Button>
      </form>
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {data && data.items.length === 0 && <Empty title="Nothing here">Try another state or clear the filters.</Empty>}
      {data && data.items.length > 0 && (
        <Card className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line text-xs text-muted">
              <tr>
                <th className="p-2 font-medium">Item</th>
                <th className="p-2 font-medium">Place</th>
                <th className="p-2 font-medium">Source</th>
                <th className="p-2 font-medium">Category</th>
                <th className="p-2 text-right font-medium">Views</th>
                <th className="p-2 font-medium">Posted</th>
                <th className="p-2 font-medium">State</th>
                <th className="p-2" />
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => {
                const href = safeUrl(item.url);
                const title = item.title ?? (item.status === 'taken_down' ? '(removed on request)' : '(no title)');
                return (
                  <tr key={item.id} className="border-b border-line last:border-0">
                    <td className="max-w-md p-2">
                      {href ? <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium underline-offset-2 hover:underline">{title}</a> : <span className="font-medium">{title}</span>}
                      {item.author && <div className="text-xs text-muted">{item.author.displayName ?? item.author.handle}</div>}
                    </td>
                    <td className="p-2">{item.place?.name ?? <span className="text-muted">none</span>}</td>
                    <td className="p-2">{item.source}</td>
                    <td className="p-2">{item.enrichment?.category ?? ''}</td>
                    <td className="p-2 text-right tabular-nums">{item.engagement?.views == null ? '' : compact(item.engagement.views)}</td>
                    <td className="whitespace-nowrap p-2 text-muted">{relativeTime(item.publishedAt ?? item.createdAt)}</td>
                    <td className="p-2"><Badge tone={TONE[item.status]}>{item.status.replace('_', ' ')}</Badge></td>
                    <td className="whitespace-nowrap p-2 text-right">
                      {user.can('content:moderate') && item.status === 'published' && <Button size="sm" variant="danger" onClick={() => void act(item, 'unpublish')}>Unpublish</Button>}
                      {user.can('content:moderate') && item.status === 'unpublished' && <Button size="sm" onClick={() => void act(item, 'approve')}>Publish again</Button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}
      <div className="flex items-center gap-3 text-sm text-muted">
        <span aria-live="polite">{total === 0 ? 'No items' : `${offset + 1}–${Math.min(offset + PAGE, total)} of ${total}`}</span>
        <Button size="sm" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</Button>
        <Button size="sm" disabled={offset + PAGE >= total || loading} onClick={() => setOffset(offset + PAGE)}>Next</Button>
      </div>
    </div>
  );
}
