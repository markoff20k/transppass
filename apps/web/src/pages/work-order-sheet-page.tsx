import { brand } from '@/brand/brand';
import { useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { WORK_ORDER_TYPE_LABELS, type WorkOrderDetail } from '@app/shared';
import { api } from '@/lib/api-client';
import { CarCode } from '@/components/ui/car-code';
import { BrandLoader } from '@/components/brand/brand-loader';

const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (iso: string | Date | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * Ficha de serviço do mecânico: a OS em uma folha A4, preto e branco. O mecânico não
 * usa o sistema; o encarregado imprime a ficha na Garagem e ela vai para a valeta com
 * os serviços, espaço para marcar o feito, início e fim, peças e observações.
 * Abre em aba própria e já chama a impressão.
 */
export function WorkOrderSheetPage() {
  const { id = '' } = useParams();
  const q = useQuery({ queryKey: ['work-order', id], queryFn: () => api.get<WorkOrderDetail>(`/work-orders/${id}`), enabled: Boolean(id) });
  const printed = useRef(false);

  useEffect(() => {
    document.title = q.data ? `Ficha ${q.data.code}` : 'Ficha de serviço';
    if (!q.data || printed.current) return;
    printed.current = true;
    // Um respiro para as fontes carregarem antes de abrir a impressão.
    const t = setTimeout(() => window.print(), 600);
    return () => clearTimeout(t);
  }, [q.data]);

  if (q.isPending) return <BrandLoader size={44} label="Montando a ficha" />;
  if (!q.data) return <p className="osf-error">Não foi possível abrir a OS.</p>;
  const wo = q.data;
  const tasks = wo.tasks.filter((t) => t.status !== 'CANCELLED');
  const lines = tasks.length ? tasks.map((t) => ({ code: t.code, description: t.description })) : [{ code: 'S01', description: wo.reason ?? '' }];

  return (
    <div className="osf-stage">
      <div className="osf-toolbar">
        <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => window.print()}>
          <Printer size={14} aria-hidden /> Imprimir
        </button>
      </div>
      <article className="osf-page">
        <header className="osf-head">
          <div>
            <div className="osf-brand">{`${brand.wordmark} · Ficha de serviço`}</div>
            <div className="osf-os">{wo.code}</div>
          </div>
          <div className="osf-car">
            <CarCode code={wo.vehicleCode} />
          </div>
        </header>
        <div className="osf-grid">
          <div><span>Entrada</span><b>{stamp(wo.openedAt)}</b></div>
          <div><span>Previsão de saída</span><b>{stamp(wo.estimatedCompletionAt)}</b></div>
          <div><span>Tipo</span><b>{WORK_ORDER_TYPE_LABELS[wo.type]}</b></div>
          <div><span>Impressa</span><b>{stamp(new Date())}</b></div>
        </div>
        <div className="osf-fail">
          <span>Falha relatada</span>
          <b>{wo.reason ?? '—'}</b>
        </div>
        <h3>Serviços</h3>
        <table className="osf-table">
          <thead>
            <tr><th /><th>O que fazer</th><th>Feito</th><th>Início</th><th>Fim</th></tr>
          </thead>
          <tbody>
            {lines.map((t) => (
              <tr key={t.code}>
                <td className="osf-n">{t.code}</td>
                <td>{t.description}</td>
                <td className="osf-sq" />
                <td className="osf-line" />
                <td className="osf-line" />
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Peças usadas</h3>
        <table className="osf-table osf-table--parts">
          <thead>
            <tr><th>Peça</th><th>Qtd.</th><th>Código</th></tr>
          </thead>
          <tbody>
            {[0, 1, 2, 3].map((i) => (
              <tr key={i}><td className="osf-line" /><td className="osf-line" /><td className="osf-line" /></tr>
            ))}
          </tbody>
        </table>
        <h3>Observações do mecânico</h3>
        <div className="osf-notes" />
        <footer className="osf-sign">
          <div><span>Mecânico (matrícula)</span></div>
          <div><span>Encarregado</span></div>
        </footer>
      </article>
    </div>
  );
}
