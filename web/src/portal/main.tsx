import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../shared/styles.css';
import { App } from './App';

// Pages live at /p/<operator>, for example /p/bakuli
const slug = window.location.pathname.split('/')[2] ?? '';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App slug={slug.toLowerCase()} />
  </StrictMode>,
);
