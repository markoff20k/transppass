import { Fragment, type ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';

/**
 * Tabela que virou lista de cartões, para o celular e o tablet em pé.
 *
 *   <MobileList label="Contas">
 *     {rows.map((u) => (
 *       <MobileCard
 *         key={u.id}
 *         title={u.name}
 *         subtitle={u.email}
 *         badge={<span className="tp-badge tp-badge--success">Ativa</span>}
 *         meta={[{ label: 'Matrícula', value: u.registration }, { label: 'Desde', value: '12/03/2026' }]}
 *         next="Toque para editar"
 *         onOpen={() => edit(u)}
 *       />
 *     ))}
 *   </MobileList>
 *
 * Regras: um cartão por linha da tabela; o selo de situação é o mesmo da tabela (um formato só);
 * nenhum texto é cortado (títulos e valores quebram a linha e o cartão cresce); no tablet a lista
 * tem duas colunas.
 */
/**
 * Texto comprido sem espaço (e-mail, endereço): marca onde a linha pode quebrar, depois de @, ponto,
 * barra e sublinhado. Sem isso o navegador parte a palavra em qualquer letra. Use só em texto desse
 * tipo: `subtitle={breakable(u.email)}`. Em número ("1.234") o ponto não é lugar de quebra.
 */
export function breakable(text: string): ReactNode {
  // Cada pedaço termina no separador: "manutencao@" "transppass." "local".
  const parts = text.match(/[^@./_]*[@./_]|[^@./_]+$/g);
  if (!parts || parts.length < 2) return text;
  return parts.map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

export function MobileList({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <ul className={`m-list${className ? ` ${className}` : ''}`} aria-label={label}>
      {children}
    </ul>
  );
}

export interface MobileCardMeta {
  label: string;
  value: ReactNode;
  /** Valor em atraso: roxo, como em toda tela. */
  late?: boolean;
}

interface CardProps {
  /** O que identifica a linha: nome, falha, número da OS. */
  title: ReactNode;
  /** Linha de apoio sob o título e o selo, na largura inteira do cartão (e-mail, modelo · tecnologia). */
  subtitle?: ReactNode;
  /** O que vem antes do título (o carro, em destaque: <CarCode />). */
  lead?: ReactNode;
  /** Selo de situação, o mesmo da tabela. */
  badge?: ReactNode;
  /** Aviso em linha própria (segurança, fast-track): <FailureFlags />. */
  flag?: ReactNode;
  /** Próximo passo: o que falta fazer nesta linha. */
  next?: ReactNode;
  /** Pares rótulo/valor: as demais colunas da tabela. */
  meta?: readonly MobileCardMeta[];
  /** Botões da linha (ficam no pé do cartão, com 44 px de altura). */
  actions?: ReactNode;
  /** Toque no cartão: abre a linha (o mesmo do clique na linha da tabela). */
  onOpen?: () => void;
  /** Nome acessível do toque no cartão; padrão, o título. */
  openLabel?: string;
  /** Linha apagada (registro desativado). */
  muted?: boolean;
  className?: string;
}

export function MobileCard({ title, subtitle, lead, badge, flag, next, meta, actions, onOpen, openLabel, muted, className }: CardProps) {
  const shownMeta = (meta ?? []).filter((m) => m.value !== null && m.value !== undefined && m.value !== '');
  return (
    <li className={`m-card${onOpen ? ' is-clickable' : ''}${muted ? ' is-muted' : ''}${className ? ` ${className}` : ''}`}>
      <div className="m-card__top">
        <div className="m-card__id">
          {lead != null && <div className="m-card__lead">{lead}</div>}
          {onOpen ? (
            <button type="button" className="m-card__title m-card__hit" onClick={onOpen} aria-label={openLabel}>
              {title}
            </button>
          ) : (
            <div className="m-card__title">{title}</div>
          )}
        </div>
        {badge != null && <div className="m-card__badge">{badge}</div>}
        {subtitle != null && <div className="m-card__sub">{subtitle}</div>}
      </div>
      {flag != null && <div className="m-card__flag">{flag}</div>}
      {next != null && (
        <div className="m-card__next">
          <ArrowRight size={16} aria-hidden />
          <span>{next}</span>
        </div>
      )}
      {shownMeta.length > 0 && (
        <dl className="m-card__meta">
          {shownMeta.map((m) => (
            <div key={m.label}>
              <dt>{m.label}</dt>
              <dd className={m.late ? 'is-late' : undefined}>{m.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {actions != null && <div className="m-card__actions">{actions}</div>}
    </li>
  );
}
