import { useEffect, useState } from 'react';

/** "12 min", "3 h 10", "2 dias": o tempo de espera em leitura de pátio. */
export function waitLabel(minutes: number, days = 'dias'): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) {
    const h = Math.floor(m / 60);
    const rest = m % 60;
    return rest ? `${h} h ${String(rest).padStart(2, '0')}` : `${h} h`;
  }
  return `${Math.floor(m / (24 * 60))} ${days}`;
}

/** Relógio da tela: muda a cada `everyMs`, para o tempo de espera correr sem buscar de novo. */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
