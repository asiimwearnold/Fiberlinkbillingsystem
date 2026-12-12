import { useState } from 'react';
import { errorMessage } from '../../shared/api';
import { formatDateTime } from '../../shared/format';
import { Async, Button, Card, Empty, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface Entry {
  id: number;
  actorType: string;
  actorId: string | null;
  action: string;
  entity: string | null;
  entityId: string | null;
  createdAt: string;
}

const PAGE = 50;

const ACTORS: Record<string, string> = { staff: 'Team member', api_key: 'API key', system: 'System', platform: 'Platform' };

export function Audit() {
  const { api } = useAuth();
  const toast = useToast();
  const first = useAsync(() => api.get<{ entries: Entry[] }>(`/v1/audit?limit=${PAGE}&offset=0`), []);
  const [more, setMore] = useState<Entry[]>([]);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function loadMore(current: number) {
    setBusy(true);
    try {
      const r = await api.get<{ entries: Entry[] }>(`/v1/audit?limit=${PAGE}&offset=${current}`);
      setMore((m) => [...m, ...r.entries]);
      if (r.entries.length < PAGE) setDone(true);
    } catch (err) {
      toast(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Activity log</h1>
        <span className="muted">Who changed what, newest first</span>
      </div>
      <Card>
        <Async state={first}>
          {(d) => {
            const all = [...d.entries, ...more];
            return all.length === 0 ? (
              <Empty title="Nothing recorded yet" />
            ) : (
              <>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>What happened</th>
                        <th>By</th>
                      </tr>
                    </thead>
                    <tbody>
                      {all.map((e) => (
                        <tr key={e.id}>
                          <td>{formatDateTime(e.createdAt, true)}</td>
                          <td className="mono">{e.action}</td>
                          <td>{ACTORS[e.actorType] ?? e.actorType}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {d.entries.length === PAGE && !done ? (
                  <div className="actions">
                    <Button variant="secondary" loading={busy} onClick={() => loadMore(all.length)}>
                      Show older
                    </Button>
                  </div>
                ) : null}
              </>
            );
          }}
        </Async>
      </Card>
    </>
  );
}
