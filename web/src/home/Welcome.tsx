const services = [
  {
    number: '01',
    title: 'Plans & access',
    description: 'Set up clear pricing, time limits and speed options for your Wi-Fi packages.',
  },
  {
    number: '02',
    title: 'Vouchers & customers',
    description: 'Create access vouchers and keep customer details and subscriptions together.',
  },
  {
    number: '03',
    title: 'Payments & reports',
    description: 'Track payment status and review the activity that helps you run your business.',
  },
  {
    number: '04',
    title: 'Network operations',
    description: 'See router and FreeRADIUS activity alongside your everyday billing work.',
  },
  {
    number: '05',
    title: 'Team & controls',
    description: 'Give staff the right level of access and manage your API keys in one place.',
  },
];

export function Welcome() {
  return (
    <div className="welcome" id="top">
      <header className="welcome-header">
        <a className="welcome-brand" href="/" aria-label="Fiberlink home">
          <span className="welcome-brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" fill="none">
              <path d="M5 12a16 16 0 0 1 22 0M9 17a10 10 0 0 1 14 0m-10 5a4 4 0 0 1 6 0" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
              <circle cx="16" cy="26" r="1.7" fill="currentColor" />
            </svg>
          </span>
          <span className="welcome-brand-copy">
            <strong>Fiberlink</strong>
            <small>HOTSPOT OPERATIONS</small>
          </span>
        </a>
        <nav className="welcome-nav" aria-label="Main navigation">
          <a href="#services">Services</a>
          <a href="#workflow">How it works</a>
          <a className="btn btn-primary" href="/admin">
            Operator sign in <span aria-hidden="true">→</span>
          </a>
        </nav>
      </header>

      <main>
        <section className="welcome-hero" aria-labelledby="welcome-title">
          <div className="welcome-copy">
            <p className="welcome-eyebrow"><span aria-hidden="true" /> HOTSPOT BUSINESS MANAGEMENT</p>
            <h1 id="welcome-title">Run your hotspot business with <em>clarity.</em></h1>
            <p className="welcome-intro">
              Keep your Wi-Fi plans, customers, vouchers, payments and network activity in one calm, simple workspace.
            </p>
            <div className="welcome-actions">
              <a className="btn btn-primary" href="/admin">
                Open operator portal <span aria-hidden="true">→</span>
              </a>
              <a className="welcome-text-link" href="#services">
                Explore services <span aria-hidden="true">↓</span>
              </a>
            </div>
            <p className="welcome-note">Made for the people who keep local Wi-Fi businesses running.</p>
          </div>

          <div className="welcome-art" aria-hidden="true">
            <div className="welcome-orbit welcome-orbit-one" />
            <div className="welcome-orbit welcome-orbit-two" />
            <div className="welcome-network-line welcome-network-line-one" />
            <div className="welcome-network-line welcome-network-line-two" />
            <div className="welcome-float welcome-float-plans"><span /> Plans & access</div>
            <div className="welcome-float welcome-float-vouchers"><span /> Vouchers</div>
            <div className="welcome-float welcome-float-payments"><span /> Payments</div>
            <div className="welcome-hub">
              <span className="welcome-hub-icon">
                <svg viewBox="0 0 32 32" fill="none">
                  <path d="M5 12a16 16 0 0 1 22 0M9 17a10 10 0 0 1 14 0m-10 5a4 4 0 0 1 6 0" stroke="currentColor" strokeLinecap="round" strokeWidth="2.2" />
                  <circle cx="16" cy="26" r="1.7" fill="currentColor" />
                </svg>
              </span>
              <strong>One connected workspace</strong>
              <small>Business and network operations</small>
            </div>
            <div className="welcome-art-label">BUILT FOR HOTSPOT OPERATORS</div>
          </div>
        </section>

        <section className="welcome-services" id="services" aria-labelledby="services-title">
          <div className="welcome-section-heading">
            <div>
              <p className="welcome-eyebrow">TOOLS FOR DAILY OPERATIONS</p>
              <h2 id="services-title">Everything you need to run the service.</h2>
            </div>
            <p>Practical tools for selling access, supporting customers and keeping an eye on your network.</p>
          </div>
          <div className="welcome-service-grid">
            {services.map((service) => (
              <article className="welcome-service" key={service.number}>
                <span className="welcome-service-number">{service.number}</span>
                <h3>{service.title}</h3>
                <p>{service.description}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="welcome-workflow" id="workflow" aria-labelledby="workflow-title">
          <div className="welcome-workflow-copy">
            <p className="welcome-eyebrow">A CLEARER WAY TO WORK</p>
            <h2 id="workflow-title">From first connection to daily operations.</h2>
          </div>
          <div className="welcome-step">
            <span>01</span>
            <strong>Configure</strong>
            <p>Set up your plans and team access.</p>
          </div>
          <div className="welcome-step">
            <span>02</span>
            <strong>Connect customers</strong>
            <p>Manage subscribers, vouchers and payments.</p>
          </div>
          <div className="welcome-step">
            <span>03</span>
            <strong>Stay informed</strong>
            <p>Review network activity and business reports.</p>
          </div>
        </section>
      </main>

      <footer className="welcome-footer">
        <a className="welcome-brand" href="#top" aria-label="Back to top">
          <span className="welcome-brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" fill="none">
              <path d="M5 12a16 16 0 0 1 22 0M9 17a10 10 0 0 1 14 0m-10 5a4 4 0 0 1 6 0" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
              <circle cx="16" cy="26" r="1.7" fill="currentColor" />
            </svg>
          </span>
          <span className="welcome-brand-copy">
            <strong>Fiberlink</strong>
            <small>HOTSPOT OPERATIONS</small>
          </span>
        </a>
        <span>Clear tools for better-connected communities.</span>
        <a className="welcome-footer-link" href="/admin">Operator sign in</a>
      </footer>
    </div>
  );
}
