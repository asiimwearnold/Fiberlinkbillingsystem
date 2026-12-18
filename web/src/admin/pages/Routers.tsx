import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { formatDateTime } from '../../shared/format';
import { Async, Badge, Button, Card, ConfirmButton, CopyButton, Empty, Modal, SelectField, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface RouterRow {
  id: string;
  name: string;
  nasIp: string;
  siteId: string | null;
  site: string | null;
  lastSeen: string | null;
}
interface SiteRow {
  id: string;
  name: string;
  notes: string | null;
  routers: number;
}
interface RouterReveal {
  name: string;
  secret: string;
  commands: string;
  radiusApplied: boolean;
  reloadRequested: boolean;
  rotated?: boolean;
}

export function Routers() {
  const { api } = useAuth();
  const toast = useToast();
  const routers = useAsync(() => api.get<{ routers: RouterRow[]; serverAddress: string; realm: string }>('/v1/routers'), []);
  const sites = useAsync(() => api.get<{ sites: SiteRow[] }>('/v1/sites'), []);
  const [addingRouter, setAddingRouter] = useState(false);
  const [addingSite, setAddingSite] = useState(false);
  const [reveal, setReveal] = useState<RouterReveal | null>(null);

  async function rotate(r: RouterRow) {
    try {
      const out = await api.post<Omit<RouterReveal, 'name'>>(`/v1/routers/${r.id}/rotate-secret`);
      setReveal({ ...out, name: r.name, rotated: true });
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  async function remove(kind: 'routers' | 'sites', id: string, done: string) {
    try {
      await api.del(`/v1/${kind}/${id}`);
      toast(done);
      routers.reload();
      sites.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Routers</h1>
        <div className="actions" style={{ margin: 0 }}>
          <Button variant="secondary" onClick={() => setAddingSite(true)}>
            Add site
          </Button>
          <Button onClick={() => setAddingRouter(true)}>Add router</Button>
        </div>
      </div>
      <p className="muted" style={{ marginBottom: 14 }}>
        A router can only log customers in once it is added here. Each router gets its own secret, shown once when you add it.
      </p>

      <Card title="Your routers">
        <Async state={routers}>
          {(d) =>
            d.routers.length === 0 ? (
              <Empty title="No routers yet">Add your first router to get the commands that connect it to this billing system.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Router</th>
                      <th>Address</th>
                      <th>Last report</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.routers.map((r) => {
                      const recent = r.lastSeen && Date.now() - new Date(r.lastSeen).getTime() < 10 * 60_000;
                      return (
                        <tr key={r.id}>
                          <td>
                            <strong>{r.name}</strong>
                            <div className="muted">{r.site ?? 'No site'}</div>
                          </td>
                          <td className="mono">{r.nasIp}</td>
                          <td>
                            {r.lastSeen ? (
                              <>
                                <Badge tone={recent ? 'good' : 'neutral'}>{recent ? 'Reporting' : 'Quiet'}</Badge>
                                <div className="muted">{formatDateTime(r.lastSeen)}</div>
                              </>
                            ) : (
                              <Badge tone="warn">Waiting for first report</Badge>
                            )}
                          </td>
                          <td className="num">
                            <span className="actions" style={{ margin: 0, justifyContent: 'flex-end' }}>
                              <ConfirmButton small label="New secret" confirmLabel="Yes, the router will need updating" onConfirm={() => rotate(r)} />
                              <ConfirmButton small label="Remove" confirmLabel="Yes, remove" onConfirm={() => remove('routers', r.id, 'Router removed')} />
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Card>

      <Card title="Sites">
        <Async state={sites}>
          {(d) =>
            d.sites.length === 0 ? (
              <p className="muted">Sites are optional. Use them to group routers by place, for example Bakuli or Kasubi market.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Site</th>
                      <th>Routers</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.sites.map((s) => (
                      <tr key={s.id}>
                        <td>
                          <strong>{s.name}</strong>
                          {s.notes ? <div className="muted">{s.notes}</div> : null}
                        </td>
                        <td>{s.routers}</td>
                        <td className="num">
                          <ConfirmButton small label="Remove" confirmLabel="Yes, remove" onConfirm={() => remove('sites', s.id, 'Site removed')} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Card>

      {addingSite ? (
        <AddSite
          onClose={(saved) => {
            setAddingSite(false);
            if (saved) sites.reload();
          }}
        />
      ) : null}
      {addingRouter ? (
        <AddRouter
          sites={sites.data?.sites ?? []}
          onClose={(made) => {
            setAddingRouter(false);
            if (made) {
              setReveal(made);
              routers.reload();
              sites.reload();
            }
          }}
        />
      ) : null}
      {reveal ? <Reveal data={reveal} onClose={() => setReveal(null)} /> : null}
    </>
  );
}

function AddSite({ onClose }: { onClose: (saved: boolean) => void }) {
  const { api } = useAuth();
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/v1/sites', { name, ...(notes.trim() ? { notes: notes.trim() } : {}) });
      onClose(true);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Add site" onClose={() => onClose(false)}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField label="Site name" placeholder="Bakuli hub" value={name} onChange={(e) => setName(e.target.value)} required />
        <TextField label="Notes (optional)" hint="For your own records, for example where it is or who to call" value={notes} onChange={(e) => setNotes(e.target.value)} />
        <div className="actions">
          <Button type="submit" loading={busy}>
            Add site
          </Button>
          <Button variant="secondary" onClick={() => onClose(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AddRouter({ sites, onClose }: { sites: SiteRow[]; onClose: (made?: RouterReveal) => void }) {
  const { api } = useAuth();
  const [name, setName] = useState('');
  const [nasIp, setNasIp] = useState('');
  const [siteId, setSiteId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<Omit<RouterReveal, 'name'>>('/v1/routers', { name, nasIp, siteId: siteId || null });
      onClose({ ...r, name });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Add router" onClose={() => onClose()}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField label="Router name" placeholder="Bakuli main" value={name} onChange={(e) => setName(e.target.value)} required />
        <TextField
          label="Router address"
          hint="Its address inside the private tunnel, for example 10.77.0.2 (the first router), 10.77.0.3 for the next"
          inputMode="decimal"
          value={nasIp}
          onChange={(e) => setNasIp(e.target.value)}
          required
        />
        <SelectField label="Site (optional)" value={siteId} onChange={(e) => setSiteId(e.target.value)}>
          <option value="">No site</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </SelectField>
        <div className="actions">
          <Button type="submit" loading={busy}>
            Add router
          </Button>
          <Button variant="secondary" onClick={() => onClose()}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Reveal({ data, onClose }: { data: RouterReveal; onClose: () => void }) {
  return (
    <Modal title={data.rotated ? `New secret for ${data.name}` : `${data.name} added`} onClose={onClose} wide>
      <div className="note note-warn">
        {data.rotated ? 'The old secret has stopped working. ' : ''}Copy these commands now. The secret is shown only once and cannot be recovered; if you lose it, make a new one.
      </div>
      <p className="muted" style={{ marginBottom: 6 }}>
        Paste into the router (New Terminal in WinBox):
      </p>
      <pre className="mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: '#f1f5f9', padding: 12, borderRadius: 8, margin: '0 0 12px' }}>
        {data.commands}
      </pre>
      <div className="actions" style={{ marginBottom: 14 }}>
        <CopyButton text={data.commands} label="Copy commands" />
        <CopyButton text={data.secret} label="Copy secret only" />
      </div>
      {!data.radiusApplied ? (
        <div className="note note-info">
          FreeRADIUS is not installed on this server, so the router is recorded but cannot log customers in yet. This is
          normal on a preview site. On a server installed with <span className="mono">deploy/install-platform.sh</span>,
          FreeRADIUS is set up automatically.
        </div>
      ) : data.reloadRequested ? (
        <div className="note note-good">FreeRADIUS is restarting itself so it knows about this router. Allow a few seconds.</div>
      ) : (
        <div className="note note-warn">
          Tell FreeRADIUS about the change by running <span className="mono">sudo systemctl restart freeradius</span> on the server.
        </div>
      )}
      <div className="actions">
        <Button onClick={onClose}>I have saved it</Button>
      </div>
    </Modal>
  );
}
