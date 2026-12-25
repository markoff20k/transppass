import { useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  POSITION_OPTIONS,
  failureModesFor,
  VMRS_SYSTEMS,
  composeFailureCode,
  resolveFailureFlags,
  subsystemByCode,
  subsystemsOf,
  type ResolvedFlags,
} from '@app/shared';
import { useFailureRules, type FailureCodeValue } from './failure-code.utils';
import { FailureSearch } from './failure-search';



/**
 * O código da falha, do jeito mais simples para quem registra: "O que aconteceu?"
 * busca com as palavras da pessoa e traz as falhas mais registradas, e um clique
 * preenche Modo e Subsistema. As três listas do padrão (itens 14 e 15 do cliente:
 * Sistema → Subsistema, Modo de falha só com os modos aplicáveis, Posição quando o
 * subsistema admite) ficam em "Ajustar o código", com o modo em botões visíveis.
 * A opção genérica do sistema (-000 / 174-001) vem sempre primeiro.
 *
 * Mostra o código composto e as flags resolvidas pelas regras do PCM — a
 * mesma função que o servidor usa para bloquear, aqui só para antecipar.
 */
export function FailureCodePicker({
  value,
  onChange,
  catalogFlags,
  required = true,
  idPrefix = 'fc',
  missing,
  label = 'O que aconteceu?',
}: {
  value: FailureCodeValue;
  onChange: (next: FailureCodeValue) => void;
  /** Flags do item de atalho, para a resolução cair nele quando não há regra. */
  catalogFlags?: { isFastTrack: boolean; isSafety: boolean; isDeferrable: boolean } | null;
  required?: boolean;
  idPrefix?: string;
  /** Código obrigatório ainda incompleto (useRequired, id `${idPrefix}-search`): borda vermelha. */
  missing?: boolean;
  /** Rótulo do campo: no registro é "O que aconteceu?"; na conclusão do serviço, o defeito constatado. */
  label?: string;
}) {
  const rules = useFailureRules();
  const subsystem = subsystemByCode(value.subsystemCode);
  const systemCode = subsystem?.systemCode ?? '';
  const subsystems = useMemo(() => (systemCode ? subsystemsOf(systemCode) : []), [systemCode]);
  const positions = subsystem ? POSITION_OPTIONS[subsystem.positionType] : [];
  const complete = Boolean(value.failureModeCode && value.subsystemCode);
  const flags = complete ? resolveFailureFlags(rules.data ?? [], value, catalogFlags ?? null) : null;
  const modes = useMemo(() => failureModesFor(systemCode), [systemCode]);
  const [adjust, setAdjust] = useState(false);

  const setSystem = (code: string) => {
    // Ao trocar o sistema, cai no genérico dele — nunca deixa o subsistema órfão —
    // e o modo só fica se ainda for aplicável à nova falha.
    const generic = subsystemsOf(code).find((s) => s.isGeneric) ?? subsystemsOf(code)[0];
    const keepsMode = failureModesFor(code).some((m) => m.code === value.failureModeCode);
    onChange({ ...value, subsystemCode: generic?.code ?? '', position: '', failureModeCode: keepsMode ? value.failureModeCode : '' });
  };

  return (
    <div className="fcode">
      <div className="tp-field" data-missing={missing ? 'true' : undefined}>
        <label className="tp-label" htmlFor={`${idPrefix}-search`}>
          {label} {required && <span className="tp-label__required">obrigatório</span>}
        </label>
        <FailureSearch id={`${idPrefix}-search`} value={value} onChange={onChange} />
      </div>

      <div className={`fcode__adjust${adjust ? ' is-open' : ''}`}>
        <button type="button" className="fcode__adjust-toggle" aria-expanded={adjust} onClick={() => setAdjust(!adjust)}>
          <ChevronDown size={14} aria-hidden /> Ajustar o código <span>sistema, subsistema, modo e posição</span>
        </button>
        {adjust && (
          <div className="fcode__grid">
            <label className="tp-field">
              <span className="tp-label">Sistema</span>
              <select id={`${idPrefix}-system`} className="tp-select" value={systemCode} onChange={(e) => setSystem(e.target.value)}>
                <option value="">Onde aconteceu</option>
                {VMRS_SYSTEMS.map((s) => (
                  <option key={s.code} value={s.code}>{s.code} — {s.name}</option>
                ))}
              </select>
            </label>

            <label className="tp-field">
              <span className="tp-label">Subsistema</span>
              <select className="tp-select" value={value.subsystemCode} disabled={!systemCode} onChange={(e) => onChange({ ...value, subsystemCode: e.target.value, position: '' })}>
                {subsystems.map((s) => (
                  <option key={s.code} value={s.code}>{s.code.slice(4)} — {s.name}{s.isGeneric ? ' (genérico)' : ''}</option>
                ))}
              </select>
            </label>

            <div className="tp-field fcode__mode">
              <span className="tp-label">Modo de falha</span>
              {systemCode ? (
                <div className="fcode__modes" role="radiogroup" aria-label="Modo de falha">
                  {modes.map((m) => (
                    <button
                      key={m.code}
                      id={m === modes[0] ? `${idPrefix}-mode` : undefined}
                      type="button"
                      role="radio"
                      aria-checked={value.failureModeCode === m.code}
                      className={`fsearch__chip${value.failureModeCode === m.code ? ' is-active' : ''}`}
                      title={m.description}
                      onClick={() => onChange({ ...value, failureModeCode: m.code })}
                    >
                      {m.name}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="tp-help">Escolha primeiro o sistema.</span>
              )}
            </div>

            {positions.length > 0 && (
              <label className="tp-field">
                <span className="tp-label">Posição <span className="tp-label__hint">opcional</span></span>
                <select className="tp-select" value={value.position} onChange={(e) => onChange({ ...value, position: e.target.value })}>
                  <option value="">—</option>
                  {positions.map((p) => (
                    <option key={p.code} value={p.code}>{p.code} — {p.name}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
      </div>

      {complete && flags && (
        <div className="fcode__result">
          {/* Os selos primeiro; o código da falha fecha a linha. */}
          <FlagBadges flags={flags} />
          <code className="tp-code">{composeFailureCode(value.failureModeCode, value.subsystemCode, value.position || null)}</code>
        </div>
      )}
      {flags?.isSafety && (
        <div className="tp-alert tp-alert--danger">Falha de segurança: não volta à linha nem pode esperar.</div>
      )}
    </div>
  );
}

export function FlagBadges({ flags }: { flags: ResolvedFlags }) {
  const source: Record<ResolvedFlags['source'], string> = {
    'rule:mode+subsystem': 'regra do PCM para esta combinação',
    'rule:subsystem': 'regra do PCM para o subsistema',
    'rule:mode': 'regra do PCM para o modo de falha',
    'catalog-item': 'marcações do item do catálogo',
    default: 'sem regra: vale o padrão (pode esperar)',
  };
  return (
    <span className="tp-row" title={source[flags.source]}>
      {flags.isSafety && <span className="tp-badge tp-badge--danger">Segurança</span>}
      {flags.isFastTrack && <span className="tp-badge tp-badge--brand">Fast-track</span>}
      {flags.isDeferrable ? <span className="tp-badge">Pode esperar</span> : <span className="tp-badge">Não pode esperar</span>}
    </span>
  );
}
