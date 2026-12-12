import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { Async, Badge, Button, Card, CheckField, ConfirmButton, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface MomoState {
  configured: boolean;
  baseUrl?: string;
  targetEnv?: string;
  currency?: string;
  apiUser?: string;
  subscriptionKey?: string;
  callbackEnabled?: boolean;
}

export function Settings() {
  const { api } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.get<{ mtn_momo: MomoState }>('/v1/settings/payments'), []);
  const [editing, setEditing] = useState(false);

  return (
    <>
      <div className="page-head">
        <h1>Settings</h1>
      </div>
      <Card title="MTN Mobile Money">
        <Async state={state}>
          {({ mtn_momo: m }) => (
            <>
              {m.configured ? (
                <>
                  <p style={{ marginBottom: 10 }}>
                    <Badge tone="good">Connected</Badge>
                  </p>
                  <dl style={{ margin: '0 0 14px', display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 16px' }}>
                    <dt className="muted">Address</dt>
                    <dd style={{ margin: 0 }}>{m.baseUrl}</dd>
                    <dt className="muted">Environment</dt>
                    <dd style={{ margin: 0 }}>{m.targetEnv}</dd>
                    <dt className="muted">Currency</dt>
                    <dd style={{ margin: 0 }}>{m.currency}</dd>
                    <dt className="muted">API user</dt>
                    <dd style={{ margin: 0 }} className="mono">
                      {m.apiUser}
                    </dd>
                    <dt className="muted">Callbacks</dt>
                    <dd style={{ margin: 0 }}>{m.callbackEnabled ? 'On' : 'Off'}</dd>
                  </dl>
                  <div className="actions">
                    <Button variant="secondary" onClick={() => setEditing(true)}>
                      Replace credentials
                    </Button>
                    <ConfirmButton
                      label="Disconnect"
                      confirmLabel="Yes, disconnect"
                      onConfirm={async () => {
                        try {
                          await api.del('/v1/settings/payments/mtn_momo');
                          toast('MTN Mobile Money disconnected');
                          setEditing(false);
                          state.reload();
                        } catch (err) {
                          toast(errorMessage(err), 'bad');
                        }
                      }}
                    />
                  </div>
                </>
              ) : (
                <div className="note note-info">Not connected yet. Paid plans cannot be bought until you add your MTN credentials.</div>
              )}
              {!m.configured || editing ? (
                <MomoForm
                  onSaved={() => {
                    setEditing(false);
                    toast('MTN Mobile Money saved');
                    state.reload();
                  }}
                />
              ) : null}
            </>
          )}
        </Async>
      </Card>
    </>
  );
}

function MomoForm({ onSaved }: { onSaved: () => void }) {
  const { api } = useAuth();
  const [baseUrl, setBaseUrl] = useState('https://momoapi.momo.africa');
  const [targetEnv, setTargetEnv] = useState('mtnuganda');
  const [currency, setCurrency] = useState('UGX');
  const [subscriptionKey, setSubscriptionKey] = useState('');
  const [apiUser, setApiUser] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [sendCallback, setSendCallback] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.put('/v1/settings/payments/mtn_momo', { baseUrl, targetEnv, currency, subscriptionKey, apiUser, apiKey, sendCallback });
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} style={{ marginTop: 16 }}>
      <h3 style={{ marginBottom: 10 }}>Enter your MTN details</h3>
      <div className="note note-info">
        Use the details MTN gave you when you were approved. Your keys are stored encrypted and are never shown again, so enter all of them each time.
      </div>
      <div className="actions" style={{ marginBottom: 14 }}>
        <Button
          variant="secondary"
          className="btn-small"
          onClick={() => {
            setBaseUrl('https://sandbox.momodeveloper.mtn.com');
            setTargetEnv('sandbox');
            setCurrency('EUR');
          }}
        >
          Fill in MTN test (sandbox) values
        </Button>
      </div>
      {error ? (
        <div className="note note-bad" role="alert">
          {error}
        </div>
      ) : null}
      <TextField label="MTN address" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required />
      <div className="row">
        <TextField label="Environment" value={targetEnv} onChange={(e) => setTargetEnv(e.target.value)} required />
        <TextField label="Currency" value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} maxLength={3} required />
      </div>
      <TextField label="Subscription key" type="password" value={subscriptionKey} onChange={(e) => setSubscriptionKey(e.target.value)} autoComplete="off" required />
      <TextField label="API user" value={apiUser} onChange={(e) => setApiUser(e.target.value)} autoComplete="off" required />
      <TextField label="API key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" required />
      <CheckField label="Ask MTN to tell us when a customer pays" hint="Optional. Needs MTN to have approved your callback address. Without it, payments are still confirmed within a minute." checked={sendCallback} onChange={(e) => setSendCallback(e.target.checked)} />
      <div className="actions">
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}
