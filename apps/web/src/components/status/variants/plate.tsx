import { BrandLogo } from '@/brand/brand-logo';
import type { StatusVariantProps } from '@/components/status/status-model';
import { StatusActionButton, StatusCopyButton, StatusShortcutLink } from '@/components/status/status-parts';
import './plate.css';

/**
 * Desenho "Placa" das telas de situação: uma peça única em relevo, de tamanho
 * contido, pousada num rebaixo. Dentro dela, o logotipo, o anel com a figura
 * no disco, o título, o detalhe numa ranhura (endereço digitado ou código de
 * referência), os botões e, numa faixa rebaixada, os atalhos do perfil.
 *
 * O anel é da família do anel de disponibilidade do Dashboard, mas não mede
 * nada: vazio na 404, aceso em grafite no erro e em verde na nova versão.
 *
 * Componente de apresentação puro: nenhum texto próprio (tudo vem do modelo)
 * e nenhum comportamento (botões, atalhos e "Copiar detalhes" saem de
 * status-parts.tsx). Classes sempre com o prefixo .st-placa; os ids dos
 * gradientes do anel também, porque id de SVG é global na página.
 */
export function Plate({ model }: StatusVariantProps) {
  const { figure, address, reference, actions, shortcuts } = model;
  const lit = figure.type === 'icon';
  const hasShortcuts = shortcuts.items.length > 0;

  return (
    <div className="st-placa" data-tone={model.kind} data-foot={hasShortcuts ? 'yes' : 'no'}>
      <div className="st-placa__set">
        <main className="st-placa__tray">
          <div className="st-placa__plate">
            <header className="st-placa__head">
              <BrandLogo height={44} className="st-placa__logo" />
            </header>

            <div className="st-placa__body">
              <div className="st-placa__ring" role="img" aria-label={figure.label}>
                <svg viewBox="0 0 220 220" aria-hidden focusable="false">
                  <defs>
                    <linearGradient id="st-placa-trk" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0" className="st-placa__stop-trk-a" />
                      <stop offset="1" className="st-placa__stop-trk-b" />
                    </linearGradient>
                    <linearGradient id="st-placa-tube" x1=".1" y1="0" x2=".9" y2="1">
                      <stop offset="0" className="st-placa__stop-t1" />
                      <stop offset=".5" className="st-placa__stop-t2" />
                      <stop offset="1" className="st-placa__stop-t3" />
                    </linearGradient>
                    <linearGradient id="st-placa-spec" x1=".15" y1="0" x2=".75" y2=".9">
                      <stop offset="0" stopColor="#fff" stopOpacity=".75" />
                      <stop offset=".55" stopColor="#fff" stopOpacity="0" />
                    </linearGradient>
                    <linearGradient id="st-placa-shade" x1=".2" y1=".1" x2=".85" y2="1">
                      <stop offset=".45" stopColor="#000" stopOpacity="0" />
                      <stop offset="1" stopColor="#000" className="st-placa__stop-shade" />
                    </linearGradient>
                    <radialGradient id="st-placa-disc" cx=".36" cy=".28" r=".9">
                      <stop offset="0" className="st-placa__stop-disc-a" />
                      <stop offset="1" className="st-placa__stop-disc-b" />
                    </radialGradient>
                    <filter id="st-placa-drop" x="-30%" y="-30%" width="160%" height="170%">
                      <feGaussianBlur in="SourceAlpha" stdDeviation="5" />
                      <feOffset dy="7" />
                      <feComponentTransfer>
                        <feFuncA type="linear" slope=".34" />
                      </feComponentTransfer>
                      <feMerge>
                        <feMergeNode />
                        <feMergeNode in="SourceGraphic" />
                      </feMerge>
                    </filter>
                    <filter id="st-placa-soft" x="-30%" y="-30%" width="160%" height="170%">
                      <feGaussianBlur in="SourceAlpha" stdDeviation="4" />
                      <feOffset dy="5" />
                      <feComponentTransfer>
                        <feFuncA type="linear" slope=".2" />
                      </feComponentTransfer>
                      <feMerge>
                        <feMergeNode />
                        <feMergeNode in="SourceGraphic" />
                      </feMerge>
                    </filter>
                  </defs>
                  {/* O trilho, sempre; o tubo aceso só quando a figura é um ícone (erro, nova versão). */}
                  <circle cx="110" cy="110" r="92" fill="none" stroke="url(#st-placa-trk)" strokeWidth="18" />
                  {lit && (
                    <>
                      <g filter="url(#st-placa-drop)">
                        <circle cx="110" cy="110" r="92" fill="none" stroke="url(#st-placa-tube)" strokeWidth="18" />
                      </g>
                      <circle cx="110" cy="110" r="97" fill="none" stroke="url(#st-placa-spec)" strokeWidth="3.5" />
                      <circle cx="110" cy="110" r="86.5" fill="none" stroke="url(#st-placa-shade)" strokeWidth="5" />
                    </>
                  )}
                  <circle cx="110" cy="110" r="76" fill="url(#st-placa-disc)" filter="url(#st-placa-soft)" />
                  <circle className="st-placa__disc-edge" cx="110" cy="110" r="75.5" fill="none" strokeWidth="1" />
                </svg>
                <div className="st-placa__disc" aria-hidden>
                  {figure.type === 'code' ? (
                    <b className="st-placa__code">{figure.text}</b>
                  ) : (
                    <figure.icon className="st-placa__glyph" strokeWidth={1.3} />
                  )}
                  <span className="st-placa__caption">{figure.caption}</span>
                </div>
              </div>

              <div className="st-placa__copy">
                <h1 className="st-placa__title">{model.title}</h1>
                <p className="st-placa__text">{model.text}</p>

                {address && (
                  <div className="st-placa__slot st-placa__slot--path">
                    <dl className="st-placa__facts">
                      <div className="st-placa__fact">
                        <dt>{address.label}</dt>
                        <dd title={address.value}>{address.value}</dd>
                      </div>
                    </dl>
                  </div>
                )}

                {reference && (
                  <div className="st-placa__slot st-placa__slot--ref">
                    <dl className="st-placa__facts">
                      <div className="st-placa__fact">
                        <dt>{reference.codeLabel}</dt>
                        <dd>{reference.code}</dd>
                      </div>
                      <div className="st-placa__fact">
                        <dt>{reference.screenLabel}</dt>
                        <dd title={reference.screen}>{reference.screen}</dd>
                      </div>
                    </dl>
                    <StatusCopyButton copy={reference.copy} className="st-placa__mini" />
                  </div>
                )}

                <div className="st-placa__acts">
                  {actions.map((action) => (
                    <StatusActionButton
                      key={action.id}
                      action={action}
                      className={`tp-btn ${action.primary ? 'tp-btn--primary' : 'tp-btn--ghost'} st-placa__btn`}
                    />
                  ))}
                </div>
              </div>
            </div>

            {hasShortcuts && (
              <nav className="st-placa__foot" data-few={shortcuts.items.length <= 2 ? 'yes' : 'no'} aria-label={shortcuts.label}>
                <h2 className="st-placa__foot-label">{shortcuts.label}</h2>
                <ul className="st-placa__keys">
                  {shortcuts.items.map((shortcut) => (
                    <li key={shortcut.key}>
                      <StatusShortcutLink shortcut={shortcut} hard={shortcuts.hard} className="st-placa__key">
                        <i className="st-placa__key-icon" aria-hidden>
                          <shortcut.icon />
                        </i>
                        <span title={shortcut.label}>{shortcut.label}</span>
                      </StatusShortcutLink>
                    </li>
                  ))}
                </ul>
              </nav>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
