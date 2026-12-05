'use client';

import { useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Dialog, Field, Input, Notice, PageHeader, Switch } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { minutesText, money, percent, relativeTime } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

interface Run {
  id: string;
  status: string;
  startedAt: string;
  itemsFound: number;
  costCents: number;
  error: string | null;
  target: string;
}
interface Connector {
  key: string;
  name: string;
  source: string;
  tier: number;
  billing: 'free' | 'paid';
  needs: string | null;
  allowed: boolean;
  enabled: boolean;
  dailyBudgetCents: number | null;
  monthlyBudgetCents: number | null;
  rateLimitPerMinute: number | null;
  circuitState: 'closed' | 'open' | 'half_open';
  score: number | null;
  spentTodayCents: number;
  spentMonthCents: number;
  runs24h: number;
  failed24h: number;
  items24h: number;
  targets: { active: number; total: number };
  lastRuns: Run[];
}
interface Interval {
  dataType: string;
  defaultNormalMinutes: number;
  defaultHighSeasonMinutes: number;
  normalMinutes: number | null;
  highSeasonMinutes: number | null;
}
interface Sources {
  paidServicesEnabled: boolean;
  connectors: Connector[];
  settings: { intervals: Interval[]; budget: { dailyCents: number | null; monthlyCents: number | null } };
}

const TIER: Record<number, string> = { 1: 'Tier 1 · official API', 2: 'Tier 2 · paid provider', 3: 'Tier 3 · direct' };
const DATA_TYPE: Record<string, string> = {
  trending: 'Trending (hashtags, keywords)',
  account_posts: 'Account posts',
  engagement: 'Engagement counts',
  reviews: 'Reviews',
  place_facts: 'Place facts',
  site: 'Blogs and news sites',
};

/** "12.50" -> 1250 cents; empty -> null (no cap). */
function toCents(text: string): number | null | undefined {
  if (!text.trim()) return null;
  const value = Number(text.replace(',', '.'));
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : undefined;
}
function toWhole(text: string): number | null | undefined {
  if (!text.trim()) return null;
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function LimitsDialog({ connector, onClose, onSaved }: { connector: Connector | undefined; onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connector) return;
    const form = new FormData(event.currentTarget);
    const daily = toCents(String(form.get('daily') ?? ''));
    const monthly = toCents(String(form.get('monthly') ?? ''));
    const rate = toWhole(String(form.get('rate') ?? ''));
    if (daily === undefined || monthly === undefined) return setError('A budget is an amount such as 25 or 12.50, or empty for no cap.');
    if (rate === undefined) return setError('The rate limit is a whole number of calls per minute, or empty for the default.');
    setBusy(true);
    setError(undefined);
    try {
      await api(`sources/${connector.key}`, { method: 'PATCH', body: { dailyBudgetCents: daily, monthlyBudgetCents: monthly, rateLimitPerMinute: rate } });
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={connector !== undefined} onClose={onClose} title={connector ? `Limits for ${connector.name}` : 'Limits'}>
      {connector ? (
        <form onSubmit={submit} className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Daily budget" hint="Empty: no cap.">
              <Input name="daily" inputMode="decimal" defaultValue={connector.dailyBudgetCents === null ? '' : money(connector.dailyBudgetCents)} />
            </Field>
            <Field label="Monthly budget" hint="Empty: no cap.">
              <Input name="monthly" inputMode="decimal" defaultValue={connector.monthlyBudgetCents === null ? '' : money(connector.monthlyBudgetCents)} />
            </Field>
          </div>
          <Field label="Rate limit (calls per minute)" hint="Empty: the connector's own default. This can only slow it down.">
            <Input name="rate" inputMode="numeric" defaultValue={connector.rateLimitPerMinute ?? ''} />
          </Field>
          <p className="text-xs text-muted">At 80% of a budget the panel warns; at 100% this connector stops and only official (tier 1) sources keep running.</p>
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

function ConnectorCard({ c, manage, busy, onToggle, onRun, onLimits }: { c: Connector; manage: boolean; busy: boolean; onToggle: (next: boolean) => void; onRun: () => void; onLimits: () => void }) {
  return (
    <Card className="flex flex-col p-4" role="group" aria-label={c.name}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold">{c.name}</h3>
          <p className="text-xs text-muted">
            <code>{c.key}</code> · {TIER[c.tier] ?? `Tier ${c.tier}`}
          </p>
        </div>
        <Switch checked={c.enabled && c.allowed} disabled={!manage || busy || !c.allowed} label={`${c.enabled ? 'Switch off' : 'Switch on'} ${c.name}`} onChange={onToggle} />
      </div>

      <div className="mt-2 flex flex-wrap gap-1.5">
        <Badge tone={c.billing === 'free' ? 'good' : 'warn'}>{c.billing === 'free' ? 'Free' : 'Paid'}</Badge>
        {!c.allowed ? <Badge tone="neutral">Off: zero-spend mode</Badge> : c.enabled ? <Badge tone="accent">On</Badge> : <Badge>Off</Badge>}
        {c.circuitState !== 'closed' ? <Badge tone="bad">{c.circuitState === 'open' ? 'Paused after failures' : 'Testing after failures'}</Badge> : null}
      </div>
      {!c.allowed ? <p className="mt-2 text-xs text-muted">This connector costs money per call. It cannot be switched on or run while PAID_SERVICES_ENABLED is false.</p> : null}

      <dl className="mt-3 grid grid-cols-3 gap-x-3 gap-y-2 text-xs">
        <div>
          <dt className="text-muted">Score (30 days)</dt>
          <dd className="text-sm font-medium tabular-nums">{percent(c.score)}</dd>
        </div>
        <div>
          <dt className="text-muted">Runs, 24 h</dt>
          <dd className="text-sm font-medium tabular-nums">
            {c.runs24h}
            {c.failed24h ? <span className="text-bad"> · {c.failed24h} failed</span> : null}
          </dd>
        </div>
        <div>
          <dt className="text-muted">Items, 24 h</dt>
          <dd className="text-sm font-medium tabular-nums">{c.items24h}</dd>
        </div>
        <div>
          <dt className="text-muted">Spent today</dt>
          <dd className="text-sm font-medium tabular-nums">
            {money(c.spentTodayCents)}
            <span className="font-normal text-muted"> / {c.dailyBudgetCents === null ? 'no cap' : money(c.dailyBudgetCents)}</span>
          </dd>
        </div>
        <div>
          <dt className="text-muted">Spent this month</dt>
          <dd className="text-sm font-medium tabular-nums">
            {money(c.spentMonthCents)}
            <span className="font-normal text-muted"> / {c.monthlyBudgetCents === null ? 'no cap' : money(c.monthlyBudgetCents)}</span>
          </dd>
        </div>
        <div>
          <dt className="text-muted">Rate limit</dt>
          <dd className="text-sm font-medium tabular-nums">{c.rateLimitPerMinute === null ? 'default' : `${c.rateLimitPerMinute}/min`}</dd>
        </div>
      </dl>

      <div className="mt-3 border-t border-line pt-3">
        <p className="mb-1.5 text-xs font-medium text-muted">Last runs</p>
        {c.lastRuns.length === 0 ? (
          <p className="text-xs text-muted">No runs yet.</p>
        ) : (
          <ul className="space-y-1 text-xs">
            {c.lastRuns.map((r) => (
              <li key={r.id} className="flex items-baseline gap-2">
                <Badge tone={r.status === 'succeeded' ? 'good' : r.status === 'failed' ? 'bad' : 'neutral'}>{r.status === 'succeeded' ? `${r.itemsFound} items` : r.status}</Badge>
                <span className="min-w-0 flex-1 truncate" title={r.error ?? r.target}>
                  {r.target}
                  {r.error ? <span className="text-bad"> · {r.error}</span> : null}
                </span>
                <span className="shrink-0 text-muted">{relativeTime(r.startedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 pt-3">
        <p className="text-xs text-muted">
          {c.targets.active} active target{c.targets.active === 1 ? '' : 's'}
          {c.needs ? (
            <>
              {' '}
              · worker needs <span className="break-all">{c.needs}</span>
            </>
          ) : null}
        </p>
        {manage ? (
          <div className="flex shrink-0 gap-2">
            <Button size="sm" onClick={onLimits} disabled={busy}>
              Limits
            </Button>
            <Button size="sm" onClick={onRun} disabled={busy || !c.allowed || !c.enabled || c.targets.active === 0} title={!c.enabled ? 'Switch the connector on first' : c.targets.active === 0 ? 'No active target for this source' : undefined}>
              Run now
            </Button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function Frequency({ settings, manage, onSaved }: { settings: Sources['settings']; manage: boolean; onSaved: () => void }) {
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const intervals: Record<string, { normalMinutes: number | null; highSeasonMinutes: number | null }> = {};
    for (const row of settings.intervals) {
      const normal = toWhole(String(form.get(`${row.dataType}.normal`) ?? ''));
      const high = toWhole(String(form.get(`${row.dataType}.high`) ?? ''));
      if (normal === undefined || high === undefined) return setError('An interval is a whole number of minutes, or empty for the default.');
      intervals[row.dataType] = { normalMinutes: normal, highSeasonMinutes: high };
    }
    const monthly = toCents(String(form.get('budget.monthly') ?? ''));
    const daily = toCents(String(form.get('budget.daily') ?? ''));
    if (monthly === undefined || daily === undefined) return setError('A budget is an amount such as 25 or 12.50, or empty for no cap.');
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await api('sources/settings', { method: 'PATCH', body: { intervals, budget: { dailyCents: daily, monthlyCents: monthly } } });
      setSaved(true);
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-4">
      <h2 className="text-sm font-semibold">Frequency and total budget</h2>
      <p className="mt-1 text-xs text-muted">How often each kind of data is collected, in minutes. Leave a field empty to use the default. High season is June to September. A target with its own schedule ignores these.</p>
      <form onSubmit={submit} className="mt-3 space-y-3">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="text-xs text-muted">
              <tr>
                <th className="py-1 pr-3 font-medium">Data</th>
                <th className="py-1 pr-3 font-medium">Normal (minutes)</th>
                <th className="py-1 font-medium">High season (minutes)</th>
              </tr>
            </thead>
            <tbody>
              {settings.intervals.map((row) => (
                <tr key={row.dataType}>
                  <th scope="row" className="py-1 pr-3 font-normal">
                    {DATA_TYPE[row.dataType] ?? row.dataType}
                  </th>
                  <td className="py-1 pr-3">
                    <Input name={`${row.dataType}.normal`} aria-label={`${row.dataType}, normal season`} inputMode="numeric" disabled={!manage} defaultValue={row.normalMinutes ?? ''} placeholder={`${row.defaultNormalMinutes} (${minutesText(row.defaultNormalMinutes)})`} />
                  </td>
                  <td className="py-1">
                    <Input name={`${row.dataType}.high`} aria-label={`${row.dataType}, high season`} inputMode="numeric" disabled={!manage} defaultValue={row.highSeasonMinutes ?? ''} placeholder={`${row.defaultHighSeasonMinutes} (${minutesText(row.defaultHighSeasonMinutes)})`} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="grid max-w-md grid-cols-2 gap-3">
          <Field label="Total daily budget" hint="All connectors together. Empty: no cap.">
            <Input name="budget.daily" inputMode="decimal" disabled={!manage} defaultValue={settings.budget.dailyCents === null ? '' : money(settings.budget.dailyCents)} />
          </Field>
          <Field label="Total monthly budget" hint="Shown on the dashboard.">
            <Input name="budget.monthly" inputMode="decimal" disabled={!manage} defaultValue={settings.budget.monthlyCents === null ? '' : money(settings.budget.monthlyCents)} />
          </Field>
        </div>
        {error ? <Notice tone="bad">{error}</Notice> : null}
        {saved ? <Notice tone="good">Saved. New intervals apply from each target's next run.</Notice> : null}
        {manage ? (
          <Button type="submit" variant="primary" disabled={busy}>
            Save
          </Button>
        ) : null}
      </form>
    </Card>
  );
}

export default function SourcesPage() {
  const user = useUser();
  const manage = user.can('sources:manage');
  const { data, error, reload } = useLoad<Sources>('sources');
  const [busyKey, setBusyKey] = useState<string>();
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string }>();
  const [limits, setLimits] = useState<Connector>();

  async function act(key: string, run: () => Promise<string | void>) {
    setBusyKey(key);
    setMessage(undefined);
    try {
      const text = await run();
      if (text) setMessage({ tone: 'good', text });
      await reload();
    } catch (err) {
      setMessage({ tone: 'bad', text: errorText(err) });
    } finally {
      setBusyKey(undefined);
    }
  }

  return (
    <>
      <PageHeader title="Sources" description="Each way of collecting: switch it on or off, cap what it may spend and how fast it calls, and see how it has been doing." />
      {error ? (
        <Notice tone="bad" className="mb-4">
          {error}
        </Notice>
      ) : null}
      {!data ? (
        !error && <p className="text-sm text-muted">Loading…</p>
      ) : (
        <div className="space-y-4">
          {!data.paidServicesEnabled ? (
            <Notice tone="accent">
              <strong>Zero-spend mode.</strong> Paid connectors are locked off. Free ones (YouTube, websites) work once switched on here and once the worker has what it needs.
            </Notice>
          ) : null}
          {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {data.connectors.map((c) => (
              <ConnectorCard
                key={c.key}
                c={c}
                manage={manage}
                busy={busyKey === c.key}
                onToggle={(next) => act(c.key, () => api(`sources/${c.key}`, { method: 'PATCH', body: { enabled: next } }).then(() => `${c.name} is now ${next ? 'on' : 'off'}.`))}
                onRun={() => act(c.key, () => api<{ queued: number; targets: number }>(`sources/${c.key}/run`, { method: 'POST' }).then((r) => `Queued ${r.queued} of ${r.targets} active targets for ${c.name}.`))}
                onLimits={() => setLimits(c)}
              />
            ))}
          </div>
          <Frequency settings={data.settings} manage={manage} onSaved={() => void reload()} />
        </div>
      )}
      <LimitsDialog key={limits?.key ?? 'none'} connector={limits} onClose={() => setLimits(undefined)} onSaved={() => void reload()} />
    </>
  );
}
