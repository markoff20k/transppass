/**
 * Prévia da tela "Diagnóstico de conexão" no navegador (diag-preview.html). Não entra no APK.
 * As verificações são simuladas: o cenário vem de `?diag=<cenário>` (src/lib/netdiag-sim.ts).
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/barlow/latin-400.css';
import '@fontsource/barlow/latin-500.css';
import '@fontsource/barlow/latin-600.css';
import '@fontsource/barlow/latin-700.css';
import '@fontsource/barlow/latin-800.css';
import '@fontsource/barlow-condensed/latin-500.css';
import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-700.css';
import '../styles.css';
import { Diagnostics } from './diagnostics';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div className="stage">
      <Diagnostics onClose={() => history.back()} />
    </div>
  </StrictMode>,
);
