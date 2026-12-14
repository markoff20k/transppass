/** Quanto tempo faz, em texto curto para fila e TV: "agora", "há 35 min", "há 3h05", "há 2 dias". */
export function sinceText(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return 'agora';
  if (minutes < 60) return `há ${minutes} min`;
  if (minutes < 1440) return `há ${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`;
  const days = Math.floor(minutes / 1440);
  return days === 1 ? 'há 1 dia' : `há ${days} dias`;
}
