import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { formatDateTime } from '../../shared/format';
import { Async, Badge, Button, Card, CheckField, ConfirmButton, CopyButton, Empty, Modal, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

const SCOPES: Array<[string, string]> = [
  ['plans:read', 'See plans'],
  ['plans:write', 'Create and change plans'],
  ['customers:read', 'See customers and payments'],
  ['customers:write', 'Add customers and reset passwords'],
  ['subscriptions:write', 'Give and cancel customer plans'],
  ['vouchers:read', 'See vouchers'],
  ['vouchers:write', 'Create and redeem vouchers'],
  ['reports:read', 'See totals and reports'],
  ['traffic:read', 'See traffic and router activity'],
  ['audit:read', 'See the activity log'],
];

export function ApiKeys() {
  const { api } = useAuth();
  const toast = useToast();
  const list = useAsync(() => api.get<{ keys: KeyRow[] }>('/v1/api-keys'), []);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  return (
    <>
      <div className="page-head">
        <h1>API keys</h1>
        <Button onClick={() => setCreating(true)}>Create key</Button>
      </div>
      <p className="muted" style={{ marginBottom: 14 }}>
        Keys let other software (your own website, an app, an accounting tool) use this system. Give each key only the permissions it needs.
      </p>
      <Card>
        <Async state={list}>
          {(d) =>
            d.keys.length === 0 ? (
              <Empty title="No keys yet">
                Create a key to let other software use this system. Give each key only the permissions it needs.
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Starts with</th>
                      <th>Can</th>
                      <th>Last used</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.keys.map((k) => (
                      <tr key={k.id}>
                        <td>
                          {k.name} {k.revokedAt ? <Badge tone="bad">Revoked</Badge> : null}
                        </td>
                        <td className="mono">{k.prefix}…</td>
                        <td>{k.scopes.length} permission{k.scopes.length === 1 ? '' : 's'}</td>
                        <td>{k.lastUsedAt ? formatDateTime(k.lastUsedAt) : 'Never'}</td>
                        <td className="num">
                          {!k.revokedAt ? (
                            <ConfirmButton
                              small
                              label="Revoke"
                              confirmLabel="Yes, revoke"
                              onConfirm={async () => {
                                try {
                                  await api.del(`/v1/api-keys/${k.id}`);
                                  toast('Key revoked');
                                  list.reload();
                                } catch (err) {
                                  toast(errorMessage(err), 'bad');
                                }
                              }}
                            />
                          ) : null}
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
      {creating ? (
        <CreateKey
          onClose={(key) => {
            setCreating(false);
            if (key) {
              setCreated(key);
              list.reload();
            }
          }}
        />
      ) : null}
      {created ? (
        <Modal title="Your new key" onClose={() => setCreated(null)}>
          <div className="note note-warn">Copy it now. For safety it is shown only once and cannot be recovered.</div>
          <p className="mono" style={{ wordBreak: 'break-all', margin: '12px 0' }}>
            {created}
          </p>
          <div className="actions">
            <CopyButton text={created} label="Copy key" />
            <Button onClick={() => setCreated(null)}>I have saved it</Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

function CreateKey({ onClose }: { onClose: (key?: string) => void }) {
  const { api } = useAuth();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ key: string }>('/v1/api-keys', { name: name.trim(), scopes });
      onClose(r.key);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Create API key" onClose={() => onClose()}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField label="Name" hint="What will use this key? For example Website" value={name} onChange={(e) => setName(e.target.value)} required />
        <fieldset style={{ border: 0, padding: 0, margin: '0 0 8px' }}>
          <legend style={{ fontWeight: 600, marginBottom: 8 }}>Permissions</legend>
          {SCOPES.map(([value, text]) => (
            <CheckField
              key={value}
              label={text}
              checked={scopes.includes(value)}
              onChange={(e) => setScopes((l) => (e.target.checked ? [...l, value] : l.filter((x) => x !== value)))}
            />
          ))}
        </fieldset>
        <div className="actions">
          <Button type="submit" loading={busy} disabled={scopes.length === 0}>
            Create key
          </Button>
          <Button variant="secondary" onClick={() => onClose()}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}
