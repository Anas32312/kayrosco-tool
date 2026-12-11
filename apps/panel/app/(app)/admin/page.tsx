'use client';

import { ROLES } from '@hub/core';
import { useState, type FormEvent } from 'react';
import { useUser } from '@/components/shell';
import { Badge, Button, Card, Field, Input, Notice, PageHeader, Select } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { useLoad } from '@/lib/use-load';

interface UserRow { id: string; email: string; displayName: string; role: (typeof ROLES)[number]; active: boolean; twoFactor: boolean; lastLoginAt?: string | null }
interface AuditRow { id: string; at: string; action: string; entity: string; entityId: string | null; userId: string | null; ip: string | null }

interface Policy { requireTwoFactor: 'none' | 'admins' | 'everyone'; activeUsers: number; enrolledUsers: number; waitingUsers: number }

/** Who must use two-factor sign-in. Everyone with access to this page sees it; only an owner changes it. */
function SignInSecurity() {
  const me = useUser();
  const { data, error, reload } = useLoad<Policy>('auth/security');
  const [err, setErr] = useState<string>();
  const [saved, setSaved] = useState(false);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErr(undefined);
    setSaved(false);
    try {
      await api('auth/security', { method: 'PATCH', body: { requireTwoFactor: new FormData(e.currentTarget).get('rule') } });
      await reload();
      setSaved(true);
    } catch (x) {
      setErr(errorText(x));
    }
  }
  return (
    <section aria-labelledby="security" className="space-y-3">
      <h2 id="security" className="text-base font-semibold">Sign-in security</h2>
      {(err ?? error) && <Notice tone="bad">{err ?? error}</Notice>}
      {data && (
        <Card className="max-w-2xl space-y-3 p-4">
          <p className="text-sm">{data.enrolledUsers} of {data.activeUsers} active users have two-factor sign-in on.{data.waitingUsers > 0 ? ` ${data.waitingUsers} must still set it up; until they do they reach only their account page.` : ''}</p>
          <form key={data.requireTwoFactor} onSubmit={save} className="flex flex-wrap items-end gap-2">
            <Field label="Two-factor sign-in is required for" hint="A user it is required of signs in as usual, then must set it up before anything else opens.">
              <Select name="rule" defaultValue={data.requireTwoFactor} disabled={me.role !== 'owner'}>
                <option value="none">Nobody (each user decides)</option>
                <option value="admins">Owners and admins</option>
                <option value="everyone">Everyone</option>
              </Select>
            </Field>
            {me.role === 'owner' && <Button type="submit" variant="primary">Save rule</Button>}
            {saved && <span className="text-sm text-muted">Saved.</span>}
          </form>
          {me.role !== 'owner' && <p className="text-xs text-muted">Only an owner can change this.</p>}
        </Card>
      )}
    </section>
  );
}

function Users() {
  const me = useUser();
  const { data, error, reload } = useLoad<{ items: UserRow[] }>('users');
  const [err, setErr] = useState<string>();
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(undefined);
    try {
      await api('users', { method: 'POST', body: { email: f.get('email'), displayName: f.get('name'), role: f.get('role'), password: f.get('password') } });
      form.reset();
      await reload();
    } catch (x) {
      setErr(errorText(x));
    }
  }
  async function patch(id: string, body: object) {
    setErr(undefined);
    try { await api(`users/${id}`, { method: 'PATCH', body }); await reload(); } catch (x) { setErr(errorText(x)); }
  }
  return (
    <section aria-labelledby="users" className="space-y-3">
      <h2 id="users" className="text-base font-semibold">Users and roles</h2>
      {(err ?? error) && <Notice tone="bad">{err ?? error}</Notice>}
      {me.can('users:manage') && (
        <form onSubmit={create} className="flex flex-wrap items-end gap-2">
          <Field label="Email"><Input name="email" type="email" required /></Field>
          <Field label="Name"><Input name="name" required /></Field>
          <Field label="Role"><Select name="role" defaultValue="viewer">{ROLES.map((r) => <option key={r}>{r}</option>)}</Select></Field>
          <Field label="Password" hint="At least 12 characters"><Input name="password" type="password" minLength={12} required autoComplete="new-password" /></Field>
          <Button type="submit" variant="primary">Add user</Button>
        </form>
      )}
      {data?.items.map((u) => (
        <Card key={u.id} className="flex flex-wrap items-center gap-3 p-3">
          <span className="font-medium">{u.displayName}</span>
          <span className="text-sm text-muted">{u.email}</span>
          <Badge tone={u.active ? 'good' : 'neutral'}>{u.active ? 'active' : 'disabled'}</Badge>
          <Badge tone={u.twoFactor ? 'good' : 'neutral'}>{u.twoFactor ? 'two-factor on' : 'no two-factor'}</Badge>
          {me.can('users:manage') ? (
            <span className="ml-auto flex gap-2">
              <Select aria-label={`Role of ${u.displayName}`} value={u.role} onChange={(e) => void patch(u.id, { role: e.target.value })}>{ROLES.map((r) => <option key={r}>{r}</option>)}</Select>
              <Button size="sm" onClick={() => void patch(u.id, { active: !u.active })}>{u.active ? 'Disable' : 'Enable'}</Button>
              {u.twoFactor && u.id !== me.id && <Button size="sm" variant="danger" onClick={() => window.confirm(`Switch two-factor sign-in off for ${u.displayName}? Do this only when you are sure it is them asking (lost phone).`) && void patch(u.id, { resetTwoFactor: true })}>Reset two-factor</Button>}
            </span>
          ) : <Badge className="ml-auto">{u.role}</Badge>}
        </Card>
      ))}
    </section>
  );
}

function Audit() {
  const { data, error } = useLoad<{ items: AuditRow[] }>('audit-log?limit=100');
  return (
    <section aria-labelledby="audit" className="space-y-3">
      <h2 id="audit" className="text-base font-semibold">Audit log</h2>
      <p className="text-sm text-muted">Every change by a person, newest first. It cannot be edited or deleted.</p>
      {error && <Notice tone="bad">{error}</Notice>}
      <Card className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-xs text-muted"><tr><th className="p-2">When</th><th className="p-2">Action</th><th className="p-2">What</th><th className="p-2">Address</th></tr></thead>
          <tbody>
            {data?.items.map((a) => (
              <tr key={a.id} className="border-b border-line last:border-0">
                <td className="p-2 whitespace-nowrap" title={a.at}>{relativeTime(a.at)}</td>
                <td className="p-2">{a.action}</td>
                <td className="p-2 text-muted">{a.entity}{a.entityId ? ` ${a.entityId.slice(0, 8)}` : ''}</td>
                <td className="p-2 text-muted">{a.ip ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}

export default function AdminPage() {
  const user = useUser();
  return (
    <div className="space-y-8">
      <PageHeader title="Team and audit" />
      {user.can('users:read') ? <Users /> : <Notice tone="warn">Your role cannot see users.</Notice>}
      {user.can('users:read') && <SignInSecurity />}
      {user.can('audit:read') && <Audit />}
    </div>
  );
}
