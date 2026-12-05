'use client';

import Link from 'next/link';
import { useUser } from '@/components/shell';
import { Badge, Card, Notice, PageHeader } from '@/components/ui';
import { money, relativeTime } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

interface Dashboard {
  collectedToday: number;
  inReview: number;
  inReviewWithoutPlace: number;
  published: number;
  publishedToday: number;
  processing: number;
  rejected: number;
  collectedPerDay: { day: string; items: number }[];
  paidServicesEnabled: boolean;
  cost: { monthCents: number; todayCents: number; monthlyBudgetCents: number | null; level: 'ok' | 'warn' | 'exhausted' } | null;
  connectors: {
    enabled: number;
    total: number;
    runsToday: number;
    failedToday: number;
    failing: { key: string; name: string; circuitState: string; lastError: string | null; lastFailedAt: string | null }[];
  } | null;
}

function Stat({ label, value, detail, href }: { label: string; value: string; detail?: string; href?: string }) {
  const body = (
    <Card className={href ? 'h-full p-4 transition-colors hover:border-accent' : 'h-full p-4'}>
      <p className="text-xs font-medium text-muted">{label}</p>
      <p className="mt-1 text-3xl font-semibold tracking-tight tabular-nums">{value}</p>
      {detail ? <p className="mt-1 text-xs text-muted">{detail}</p> : null}
    </Card>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

/** Items collected per day, last 14 days. One series, so no legend; values are in the table below it for screen readers. */
function PerDay({ days }: { days: Dashboard['collectedPerDay'] }) {
  const max = Math.max(1, ...days.map((d) => d.items));
  const total = days.reduce((sum, d) => sum + d.items, 0);
  return (
    <Card className="p-4">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-sm font-semibold">Collected per day</h2>
        <p className="text-xs text-muted">Last 14 days · {total} items</p>
      </div>
      <div className="flex h-32 items-end gap-1.5" role="img" aria-label={`Items collected per day over the last 14 days, ${total} in total`}>
        {days.map((d) => (
          <div key={d.day} className="group flex h-full flex-1 flex-col justify-end" title={`${d.day}: ${d.items}`}>
            <span className="mb-1 text-center text-[10px] tabular-nums text-muted opacity-0 group-hover:opacity-100">{d.items}</span>
            <div className="rounded-t-sm bg-accent" style={{ height: `${d.items === 0 ? 0 : Math.max(3, (d.items / max) * 100)}%` }} />
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex justify-between border-t border-line pt-1 text-[10px] tabular-nums text-muted">
        <span>{days[0]?.day.slice(5)}</span>
        <span>{days.at(-1)?.day.slice(5)} (today)</span>
      </div>
      <table className="sr-only">
        <caption>Items collected per day</caption>
        <tbody>
          {days.map((d) => (
            <tr key={d.day}>
              <th scope="row">{d.day}</th>
              <td>{d.items}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export default function DashboardPage() {
  const user = useUser();
  const { data, error } = useLoad<Dashboard>('dashboard');

  return (
    <>
      <PageHeader title="Dashboard" description="What was collected, what waits for a person, and what it cost." />
      {error ? <Notice tone="bad">{error}</Notice> : null}
      {!data ? (
        !error && <p className="text-sm text-muted">Loading…</p>
      ) : (
        <div className="space-y-4">
          {!data.paidServicesEnabled ? (
            <Notice tone="accent">
              <strong>Zero-spend mode.</strong> Paid services are off (PAID_SERVICES_ENABLED=false): only YouTube and websites are collected, and nothing that costs money can run.
            </Notice>
          ) : (
            <Notice tone="warn">Paid services are on: paid connectors can run and spend money, within their budgets.</Notice>
          )}

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Collected today" value={String(data.collectedToday)} detail={data.processing ? `${data.processing} still being processed` : 'Since midnight in Albania'} />
            <Stat
              label="Waiting for review"
              value={String(data.inReview)}
              detail={data.inReviewWithoutPlace ? `${data.inReviewWithoutPlace} without a place` : 'All have a place'}
              {...(user.can('content:read') && { href: '/review' })}
            />
            <Stat label="Published" value={String(data.published)} detail={`${data.publishedToday} today · ${data.rejected} rejected in total`} />
            {data.cost ? (
              <Stat
                label="Cost this month"
                value={money(data.cost.monthCents)}
                detail={data.cost.monthlyBudgetCents === null ? `No monthly budget set · ${money(data.cost.todayCents)} today` : `of ${money(data.cost.monthlyBudgetCents)} budget · ${money(data.cost.todayCents)} today`}
                {...(user.can('sources:read') && { href: '/sources' })}
              />
            ) : (
              <Stat label="Cost this month" value="–" detail="Not shown for your role" />
            )}
          </div>

          {data.cost && data.cost.level !== 'ok' ? (
            <Notice tone={data.cost.level === 'exhausted' ? 'bad' : 'warn'}>
              {data.cost.level === 'exhausted' ? 'The monthly budget is used up: only official (tier 1) sources run until next month.' : 'More than 80% of the monthly budget is used.'}
            </Notice>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <PerDay days={data.collectedPerDay} />
            </div>
            {data.connectors ? (
              <Card className="p-4">
                <div className="mb-3 flex items-baseline justify-between">
                  <h2 className="text-sm font-semibold">Connectors</h2>
                  <p className="text-xs text-muted">
                    {data.connectors.enabled} of {data.connectors.total} on
                  </p>
                </div>
                <p className="text-sm text-muted">
                  {data.connectors.runsToday} runs today{data.connectors.failedToday ? `, ${data.connectors.failedToday} failed` : ''}.
                </p>
                {data.connectors.failing.length === 0 ? (
                  <p className="mt-3 flex items-center gap-2 text-sm">
                    <Badge tone="good">OK</Badge> No connector is failing.
                  </p>
                ) : (
                  <ul className="mt-3 space-y-3">
                    {data.connectors.failing.map((c) => (
                      <li key={c.key} className="text-sm">
                        <div className="flex items-center gap-2">
                          <Badge tone="bad">{c.circuitState === 'closed' ? 'Failing' : c.circuitState === 'open' ? 'Paused' : 'Testing'}</Badge>
                          <span className="font-medium">{c.name}</span>
                        </div>
                        {c.lastError ? <p className="mt-1 break-words text-xs text-muted">{c.lastError}</p> : null}
                        {c.lastFailedAt ? <p className="text-xs text-muted">Last failure {relativeTime(c.lastFailedAt)}</p> : null}
                      </li>
                    ))}
                  </ul>
                )}
                {data.connectors.enabled === 0 ? (
                  <p className="mt-3 text-xs text-muted">
                    Nothing is switched on yet. Turn a source on under <Link className="text-accent underline" href="/sources">Sources</Link>.
                  </p>
                ) : null}
              </Card>
            ) : null}
          </div>
        </div>
      )}
    </>
  );
}
