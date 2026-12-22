import type { ComponentType } from 'react';
import type { StatusModel, StatusVariantProps } from '@/components/status/status-model';
import { useStatusVariant } from '@/components/status/use-status-variant';
import { EmptyBay } from '@/components/status/variants/empty-bay';
import { Plate } from '@/components/status/variants/plate';
import { RouteEnd } from '@/components/status/variants/route-end';
import type { StatusVariant } from '@/lib/status-variant';
import './status-screen.css';

/**
 * Os desenhos entram no pacote principal, sem carga sob demanda: a tela de
 * erro aparece justamente quando uma parte do sistema não baixou.
 */
const DRAWINGS: Record<StatusVariant, ComponentType<StatusVariantProps>> = {
  rota: RouteEnd,
  placa: Plate,
  vaga: EmptyBay,
};

/**
 * Tela de situação em página inteira, fora do shell: a 404, o erro inesperado
 * e o "sistema atualizado" são a mesma tela com outro conteúdo (o modelo), em
 * um de três desenhos, que se revezam a cada abertura (lib/status-variant.ts).
 */
export function StatusScreen({ model }: { model: StatusModel }) {
  const variant = useStatusVariant();
  const Drawing = DRAWINGS[variant];

  return (
    <div className="st-screen" data-variant={variant} data-kind={model.kind} data-signed={model.signedIn ? 'yes' : 'no'}>
      <Drawing model={model} />
      {/* Só em desenvolvimento: a mensagem técnica, recolhida, por cima do canto da tela (não entra na composição). */}
      {model.tech && (
        <details className="st-tech">
          <summary>{model.tech.label}</summary>
          <pre>{model.tech.text}</pre>
        </details>
      )}
    </div>
  );
}
