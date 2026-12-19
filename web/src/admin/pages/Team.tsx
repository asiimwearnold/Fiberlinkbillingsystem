import { useEffect, useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { Async, Badge, Button, Card, ConfirmButton, Modal, SelectField, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface StaffRow {
  id: string;
  email: string;
  name: string;
  role: string;
  active: boolean;
  createdAt: string;
}

export const ROLE_HELP: Record<string, string> = {
  manager: 'Runs the business: customers, plans, vouchers, payments, routers, traffic and reports. Cannot change the team, keys or payment settings.',
  support: 'Helps customers: look up customers, give plans, reset passwords and record payments taken at the counter.',
  agent: 'Sells vouchers from their own wallet and sees only their own vouchers, wallet and statement.',
  viewer: 'Read-only totals (money received, customers, plans running). Cannot see any customer details. Good for investors and partners.',
};

export function Team() {
  const { api } = useAuth();
  const toast = useToast();
  const list = useAsync(() => api.get<{ staff: StaffRow[] }>('/v1/staff'), []);
  const [adding, setAdding] = useState(false);

  async function updateStaff(s: StaffRow, body: { role?: string; active?: boolean }, message: string) {
    try {
      await api.patch(`/v1/staff/${s.id}`, body);
      toast(message);
      list.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Team</h1>
        <Button onClick={() => setAdding(true)}>Add team member</Button>
      </div>
      <Card>
        <Async state={list}>
          {(d) => (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {d.staff.map((s) => (
                    <tr key={s.id}>
                      <td>{s.name}</td>
                      <td>{s.email}</td>
                      <td>
                        <Badge tone={s.role === 'owner' ? 'info' : 'neutral'}>{s.role}</Badge>
                      </td>
                      <td>{s.active ? <Badge tone="good">Active</Badge> : <Badge>Deactivated</Badge>}</td>
                      <td className="num">
                        <StaffActions staff={s} onUpdate={updateStaff} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Async>
      </Card>
      {adding ? (
        <AddMember
          onClose={(saved) => {
            setAdding(false);
            if (saved) list.reload();
          }}
        />
      ) : null}
    </>
  );
}

function StaffActions({
  staff: s,
  onUpdate,
}: {
  staff: StaffRow;
  onUpdate: (s: StaffRow, body: { role?: string; active?: boolean }, message: string) => Promise<void>;
}) {
  const [role, setRole] = useState(s.role);
  const [busy, setBusy] = useState(false);
  useEffect(() => setRole(s.role), [s.role]);
  if (s.role === 'owner') return null;
  const dirty = role !== s.role;
  return (
    <div className="actions" style={{ justifyContent: 'flex-end' }}>
      <select className="table-select" aria-label={`Role for ${s.name}`} value={role} onChange={(e) => setRole(e.target.value)}>
        <option value="manager">Manager</option>
        <option value="support">Support</option>
        <option value="agent">Agent</option>
        <option value="viewer">Viewer</option>
      </select>
      {dirty ? (
        <Button
          variant="primary"
          className="btn-small"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            await onUpdate(s, { role }, `${s.name} is now ${role}`);
            setBusy(false);
          }}
        >
          Save role
        </Button>
      ) : null}
      {s.active ? (
        <ConfirmButton
          small
          label="Deactivate"
          confirmLabel="Yes, deactivate"
          onConfirm={() => onUpdate(s, { active: false }, `${s.name} can no longer sign in`)}
        />
      ) : (
        <ConfirmButton
          small
          label="Reactivate"
          confirmLabel="Yes, reactivate"
          onConfirm={() => onUpdate(s, { active: true }, `${s.name} can sign in again`)}
        />
      )}
    </div>
  );
}

function AddMember({ onClose }: { onClose: (saved: boolean) => void }) {
  const { api } = useAuth();
  const toast = useToast();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('support');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/v1/staff', { name: name.trim(), email: email.trim(), role, password });
      toast('Team member added. Share their password with them privately.');
      onClose(true);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Add team member" onClose={() => onClose(false)}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} required />
        <TextField label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <SelectField label="Role" value={role} onChange={(e) => setRole(e.target.value)} hint={ROLE_HELP[role]}>
          <option value="manager">Manager</option>
          <option value="support">Support</option>
          <option value="agent">Agent</option>
          <option value="viewer">Viewer (read-only)</option>
        </SelectField>
        <TextField label="Password" hint="At least 10 characters. They can use it to sign in straight away." type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={10} required />
        <div className="actions">
          <Button type="submit" loading={busy}>
            Add
          </Button>
          <Button variant="secondary" onClick={() => onClose(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

