import { useState } from 'react';
import { errorMessage } from '../../shared/api';
import { formatDateTime } from '../../shared/format';
import { Async, Button, Card, Empty, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface Entry {
  id: number;
  actorType: string;
  actorId: string | null;
  actorName?: string | null;
  action: string;
  entity: string | null;
  entityId: string | null;
  createdAt: string;
}

const PAGE = 50;

const ACTORS: Record<string, string> = { staff: 'Team member', api_key: 'API key', system: 'System', platform: 'Platform' };

const ACTION_LABELS: Record<string, string> = {
  'tenant.create': 'Operator created',
  'tenant.suspend': 'Operator suspended',
  'tenant.resume': 'Operator resumed',
  'plan.create': 'Plan created',
  'plan.update': 'Plan changed',
  'customer.create': 'Customer added',
  'customer.register': 'Customer registered on the portal',
  'customer.account_id.update': 'Subscriber ID changed',
  'customer.reset_password': 'WiFi password reset',
  'customer.reminders.update': 'SMS reminders changed',
  'subscription.create': 'Plan given',
  'subscription.cancel': 'Plan cancelled',
  'subscription.free': 'Free plan started',
  'voucher_batch.create': 'Voucher batch created',
  'voucher.redeem': 'Voucher redeemed',
  'voucher.void': 'Voucher cancelled',
  'guest_voucher.redeem': 'Guest voucher activated',
  'site.create': 'Site added',
  'site.delete': 'Site removed',
  'router.create': 'Router added',
  'router.rotate_secret': 'Router secret changed',
  'router.delete': 'Router removed',
  'staff.create': 'Team member added',
  'staff.update': 'Team member changed',
  'staff.deactivate': 'Team member deactivated',
  'staff.password.change': 'Password changed',
  'api_key.create': 'API key created',
  'api_key.revoke': 'API key revoked',
  'settings.payments.update': 'Payment settings saved',
  'settings.payments.delete': 'Payment settings removed',
  'settings.reminders.update': 'Reminder settings saved',
  'payment.needs_review': 'Payment held for checking',
  'payment.manual': 'Payment recorded',
  'payment.resolve.approve': 'Payment approved',
  'payment.resolve.reject': 'Payment rejected',
  'payment.check_failed': 'Payment check failed',
  'payment.guest_sms_gave_up': 'Voucher SMS given up',
  'reminder.gave_up': 'Reminder SMS given up',
  'subscription.throttled': 'Data limit reached, speed lowered',
  'customer.disconnect': 'Customer disconnected',
  'agent.wallet.adjust': 'Agent wallet changed',
  'service_request.create': 'Install request received',
  'service_request.status': 'Install request updated',
};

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
              <Empty title="Nothing recorded yet">
                Changes made in the dashboard, by API keys and by the system appear here, newest first.
              </Empty>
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
                          <td>
                            <strong>{ACTION_LABELS[e.action] ?? e.action}</strong>
                            {ACTION_LABELS[e.action] ? <div className="table-sub muted mono">{e.action}</div> : null}
                          </td>
                          <td>{e.actorName ?? ACTORS[e.actorType] ?? e.actorType}</td>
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
