import { Fragment } from 'react';
import type { WorkOrderStage } from '@app/shared';

/**
 * Em que pé está a OS: a etapa real ("Aguardando encerramento técnico") com o que falta
 * ("2 de 2 serviços prontos"). O ponto só ganha cor onde ajuda: azul anda, vermelho é
 * retrabalho, verde está pronto; o resto é cinza. Etapa sem fato para contar mostra quem
 * dá o próximo passo ("Manutenção: lançar o serviço").
 */
export function StageLine({ stage }: { stage: WorkOrderStage | null }) {
  if (!stage) return <span className="os-stage"><i aria-hidden /><b>Sem OS</b></span>;
  const detail = stage.detail ?? (stage.owner && stage.action ? `${stage.owner}: ${stage.action}` : null);
  const facts = detail?.split(' · ') ?? [];
  return (
    // Bacalhau é âmbar (peça) em toda tela; a guarda vale também para respostas da API antiga.
    <span className={`os-stage is-${stage.key === 'BACALHAU' ? 'warning' : stage.tone}`}>
      <i aria-hidden />
      <b>{stage.label}</b>
      {/* Com mais de um fato, cada um vai num trecho: a linha quebra entre um e outro, nunca no meio. */}
      {detail && (
        <small>
          {facts.length < 2
            ? detail
            : facts.map((fact, i) => (
                <Fragment key={fact}>
                  <span>{i < facts.length - 1 ? `${fact} ·` : fact}</span>{' '}
                </Fragment>
              ))}
        </small>
      )}
    </span>
  );
}
