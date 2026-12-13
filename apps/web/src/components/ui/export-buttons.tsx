import { useState } from 'react';
import { FileSpreadsheet, FileText, Loader2 } from 'lucide-react';
import { exportReport, type ReportFormat, type ReportSpec } from '@/lib/report/report';
import { toast } from '@/lib/toast';

/**
 * PDF e Excel da tabela, com o logo e a paleta da Transppass. `build` monta o
 * relatório na hora do clique, com os filtros e a ordem que estão na tela.
 */
export function ExportButtons({ build, disabled }: { build: () => ReportSpec; disabled?: boolean }) {
  const [busy, setBusy] = useState<ReportFormat | null>(null);

  const run = async (format: ReportFormat) => {
    setBusy(format);
    try {
      const spec = build();
      await exportReport(format, spec);
      toast.success(format === 'pdf' ? 'PDF gerado' : 'Planilha gerada', {
        description: `${spec.title}: ${spec.rows.length.toLocaleString('pt-BR')} ${spec.rows.length === 1 ? spec.unit[0] : spec.unit[1]}.`,
      });
    } catch (err) {
      toast.error('Não foi possível gerar o arquivo', { description: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="export-btns" role="group" aria-label="Exportar">
      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => void run('pdf')} disabled={disabled || busy !== null} title="Relatório em PDF, pronto para imprimir ou enviar">
        {busy === 'pdf' ? <Loader2 size={14} className="is-spinning" /> : <FileText size={14} />} PDF
      </button>
      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => void run('xlsx')} disabled={disabled || busy !== null} title="Planilha do Excel com os mesmos dados">
        {busy === 'xlsx' ? <Loader2 size={14} className="is-spinning" /> : <FileSpreadsheet size={14} />} Excel
      </button>
    </div>
  );
}
