import { useState } from 'react';
import { Async, Button, Card, CopyButton, TextField, useAsync, useDebounced } from '../../shared/ui';
import { useAuth } from '../auth';

interface QrResult {
  url: string;
  svg: string;
}

function isLocalAddress(base: string): boolean {
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

export function Poster() {
  const { api, me } = useAuth();
  const slug = me?.tenant.slug ?? '';
  const [baseInput, setBaseInput] = useState(() => (me?.publicBaseUrl ?? window.location.origin).replace(/\/+$/, ''));
  const base = useDebounced(baseInput.trim().replace(/\/+$/, ''), 350);
  const qr = useAsync(
    () => api.get<QrResult>(`/v1/portal-link/qr${base ? `?base=${encodeURIComponent(base)}` : ''}`),
    [base],
  );
  const warnLocal = isLocalAddress(base);

  function downloadSvg() {
    if (!qr.data) return;
    const blob = new Blob([qr.data.svg], { type: 'image/svg+xml' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = `hotspot-qr-${slug}.svg`;
    a.click();
    URL.revokeObjectURL(href);
  }

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">CUSTOMER SIGN-UP</span>
          <h1>Hotspot QR poster</h1>
          <p className="page-subtitle">
            One link works on all your hotspots. Customers scan it to create an account, buy a bundle or request fiber
            installation.
          </p>
        </div>
        {qr.data ? (
          <Button variant="secondary" onClick={() => window.print()}>
            Print poster
          </Button>
        ) : null}
      </div>

      <div className="overview-columns">
        <Card title="Link and download">
          <TextField
            label="Public address phones can reach"
            hint="Your https domain, or your server's LAN address if phones connect to it directly. Do not use localhost for real customers."
            value={baseInput}
            onChange={(e) => setBaseInput(e.target.value)}
          />
          {warnLocal ? (
            <div className="note note-warn">
              That address only works on this computer. Phones cannot open <span className="mono">{base}</span>. Use
              your public domain (for example https://billing.example.com) or your LAN IP.
            </div>
          ) : null}
          <Async state={qr}>
            {(d) => (
              <>
                <div className="cred">
                  <div>
                    <div className="label">Customer page</div>
                    <div className="value mono" style={{ fontSize: '0.95rem', wordBreak: 'break-all' }}>
                      {d.url}
                    </div>
                  </div>
                  <CopyButton text={d.url} label="Copy link" />
                </div>
                <div className="actions" style={{ marginTop: 14 }}>
                  <Button variant="secondary" onClick={downloadSvg}>
                    Download QR (SVG)
                  </Button>
                  <Button variant="secondary" onClick={() => window.print()}>
                    Print poster
                  </Button>
                </div>
                <p className="field-hint" style={{ marginTop: 10 }}>
                  Same page as <span className="mono">/p/{slug}</span>. Customers can buy a day voucher without an
                  account, sign in with SMS, or ask for fiber installation.
                </p>
              </>
            )}
          </Async>
        </Card>

        <Card>
          <Async state={qr}>
            {(d) => (
              <div className="print-area">
                <div className="qr-poster">
                  <div className="qr-poster-head">
                    <span className="brand-mark" aria-hidden="true">
                      <svg viewBox="0 0 32 32" fill="none">
                        <path
                          d="M5 12a16 16 0 0 1 22 0M9 17a10 10 0 0 1 14 0m-10 5a4 4 0 0 1 6 0"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeWidth="2.4"
                        />
                        <circle cx="16" cy="26" r="1.7" fill="currentColor" />
                      </svg>
                    </span>
                    <div>
                      <h2>{me?.tenant.name}</h2>
                      <p>Scan to get online</p>
                    </div>
                  </div>
                  <img className="qr-poster-code" src={svgDataUrl(d.svg)} alt={`QR code for ${d.url}`} />
                  <p className="qr-poster-step">
                    <strong>1.</strong> Scan with your phone camera
                  </p>
                  <p className="qr-poster-step">
                    <strong>2.</strong> Create an account or buy a day voucher
                  </p>
                  <p className="qr-poster-step">
                    <strong>3.</strong> Connect and enjoy the WiFi
                  </p>
                  <p className="qr-poster-foot">Also ask us about fiber installation</p>
                  <p className="qr-poster-url mono">{d.url}</p>
                </div>
              </div>
            )}
          </Async>
        </Card>
      </div>
    </>
  );
}
