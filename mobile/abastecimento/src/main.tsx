import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fontes dentro do aplicativo (funciona sem internet): só o subconjunto latino e os pesos usados.
import '@fontsource/barlow/latin-400.css';
import '@fontsource/barlow/latin-500.css';
import '@fontsource/barlow/latin-600.css';
import '@fontsource/barlow/latin-700.css';
import '@fontsource/barlow/latin-800.css';
import '@fontsource/barlow-condensed/latin-500.css';
import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-700.css';
import './styles.css';
import { App } from './app';
import { startTheme } from './lib/theme';

// O index.html já pôs o tema no <html>; aqui ele é conferido com o que está guardado e passa a seguir o aparelho.
startTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
