import { ArrowRight } from 'lucide-react';
import { brand } from '@/brand/brand';
import { BrandLogo } from '@/brand/brand-logo';
import type { StatusVariantProps } from '@/components/status/status-model';
import { StatusActionButton, StatusCopyButton, StatusShortcutLink } from '@/components/status/status-parts';
import './empty-bay.css';

/**
 * Desenho "Garagem vazia" das telas de situação.
 *
 * À esquerda, o logotipo, o texto, o detalhe (endereço digitado ou código de
 * referência), os botões e os atalhos em linhas. À direita, a cena: a vaga da
 * garagem vista de cima, entre dois ônibus estacionados.
 *   - 404 ................. a vaga está vazia, com o número pintado no piso;
 *   - erro inesperado ..... a vaga está interditada (zebrado) e a divisa acende em âmbar;
 *   - sistema atualizado .. o carro novo já está na vaga e a divisa acende em verde.
 *
 * Componente de apresentação puro: nenhum texto mora aqui (tudo vem do modelo;
 * o rodapé é o da marca) e botões, atalhos e "Copiar detalhes" saem de
 * status-parts.tsx. A cena é decoração (aria-hidden), feita só de CSS e SVG em
 * linha: nada é baixado à parte, porque esta tela abre quando algo não baixou.
 * Classes sempre com o prefixo .st-vaga; ids de SVG com o prefixo st-vaga-.
 */

/** Um ônibus da cena: teto, frente e, nos vizinhos, a lateral voltada para a vaga. */
function Bus({ place }: { place: 'left' | 'center' | 'right' }) {
  return (
    <div className={`st-vaga__bus st-vaga__bus--${place}`}>
      <span className="st-vaga__bus-shadow" />
      {place !== 'center' && (
        <span className="st-vaga__bus-side">
          <span />
        </span>
      )}
      <span className="st-vaga__bus-front">
        <b className="st-vaga__tire st-vaga__tire--a" />
        <b className="st-vaga__tire st-vaga__tire--b" />
        <b className="st-vaga__mirror st-vaga__mirror--a" />
        <b className="st-vaga__mirror st-vaga__mirror--b" />
        <span className="st-vaga__face">
          <b className="st-vaga__sign" />
          <b className="st-vaga__glass" />
          <i />
          <i />
        </span>
      </span>
      <span className="st-vaga__bus-roof">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
}

const BAY = 'M240 1220V230H420V1220';
const NEIGHBOURS = 'M60 1220V230M600 1220V230';
const STRIPES = 'M92 1068l166-166M134 1068l166-166M176 1068l166-166M218 1068l166-166M260 1068l166-166M302 1068l166-166M344 1068l166-166';

export function EmptyBay({ model }: StatusVariantProps) {
  const { kind, figure, address, reference, actions, shortcuts } = model;

  // O número da vaga é o do modelo; os das vagas vizinhas são decoração, derivados dele.
  const bay = figure.type === 'code' ? figure.text : null;
  const bayNumber = bay !== null && /^\d+$/.test(bay) ? Number(bay) : null;

  return (
    <div className="st-vaga" data-kind={kind}>
      <div className="st-vaga__comp">
        <div className="st-vaga__col">
          <div className="st-vaga__brand">
            <BrandLogo height={52} />
          </div>

          <main className="st-vaga__body">
            <p className="st-vaga__kicker">
              {kind !== 'notFound' && <i className="st-vaga__dot" aria-hidden />}
              <span>{model.kicker}</span>
            </p>
            <h1 className="st-vaga__title">{model.title}</h1>
            <p className="st-vaga__text">{model.text}</p>

            {address && (
              <div className="st-vaga__detail">
                <span className="st-vaga__item st-vaga__item--path" title={address.value}>
                  <small>{address.label}</small>
                  <span>{address.value}</span>
                </span>
              </div>
            )}

            {reference && (
              <div className="st-vaga__detail">
                <span className="st-vaga__item st-vaga__item--code">
                  <small>{reference.codeLabel}</small>
                  <span>{reference.code}</span>
                </span>
                <span className="st-vaga__item st-vaga__item--path" title={reference.screen}>
                  <small>{reference.screenLabel}</small>
                  <span>{reference.screen}</span>
                </span>
                <StatusCopyButton copy={reference.copy} className="st-vaga__copy" iconSize={16} />
              </div>
            )}

            <div className="st-vaga__actions">
              {actions.map((action) => (
                <StatusActionButton
                  key={action.id}
                  action={action}
                  className={`tp-btn ${action.primary ? 'tp-btn--primary' : 'tp-btn--ghost'} tp-btn--touch st-vaga__btn`}
                />
              ))}
            </div>

            {shortcuts.items.length > 0 && (
              <nav className="st-vaga__shortcuts" aria-label={shortcuts.label}>
                <h2 className="st-vaga__shortcuts-label">{shortcuts.label}</h2>
                <ul className="st-vaga__shortcuts-list">
                  {shortcuts.items.map((shortcut) => (
                    <li key={shortcut.key}>
                      <StatusShortcutLink shortcut={shortcut} hard={shortcuts.hard} className="st-vaga__shortcut">
                        <shortcut.icon size={18} aria-hidden />
                        <span>{shortcut.label}</span>
                        <ArrowRight size={16} className="st-vaga__go" aria-hidden />
                      </StatusShortcutLink>
                    </li>
                  ))}
                </ul>
              </nav>
            )}
          </main>

          <p className="st-vaga__foot">{brand.footer}</p>
        </div>

        <div className="st-vaga__scene" aria-hidden="true">
          <div className="st-vaga__cam">
            <div className="st-vaga__floor">
              <div className="st-vaga__pool" />
              <svg viewBox="0 0 660 1100" preserveAspectRatio="none" focusable="false">
                <defs>
                  <linearGradient id="st-vaga-pit" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" className="st-vaga__pit-a" />
                    <stop offset="1" className="st-vaga__pit-b" />
                  </linearGradient>
                  <clipPath id="st-vaga-zebra">
                    <rect x="262" y="902" width="136" height="166" rx="5" />
                  </clipPath>
                </defs>
                {/* divisas das vagas vizinhas */}
                <path className="st-vaga__groove-hi" d={NEIGHBOURS} />
                <path className="st-vaga__groove" d={NEIGHBOURS} />
                {/* a vaga: canal em baixo-relevo, que acende em âmbar (erro) ou verde (versão nova) */}
                <path className="st-vaga__groove-hi" d={BAY} />
                <path className="st-vaga__groove" d={BAY} />
                {kind !== 'notFound' && <path className="st-vaga__fluid" pathLength={1} d={BAY} />}
                {/* valeta */}
                <rect className="st-vaga__pit-hi" x="296" y="352" width="68" height="452" rx="9" />
                <rect x="298" y="350" width="64" height="450" rx="8" fill="url(#st-vaga-pit)" />
                <rect className="st-vaga__pit-rim" x="298" y="350" width="64" height="450" rx="8" />
                <path className="st-vaga__pit-steps" d="M306 772h48M306 752h48M306 732h48" />
                {/* 404: o número da vaga pintado no piso */}
                {kind === 'notFound' && bay !== null && (
                  <g>
                    <text className="st-vaga__num st-vaga__num--hi" x="330" y="1054" fontSize="118" letterSpacing="4">
                      {bay}
                    </text>
                    <text className="st-vaga__num st-vaga__num--main" x="330" y="1051" fontSize="118" letterSpacing="4">
                      {bay}
                    </text>
                    {bayNumber !== null && (
                      <>
                        <text className="st-vaga__num st-vaga__num--side" x="150" y="1040" fontSize="50" letterSpacing="2">
                          {bayNumber - 1}
                        </text>
                        <text className="st-vaga__num st-vaga__num--side" x="510" y="1040" fontSize="50" letterSpacing="2">
                          {bayNumber + 1}
                        </text>
                      </>
                    )}
                  </g>
                )}
                {/* erro: zebrado de vaga interditada */}
                {kind === 'error' && (
                  <g>
                    <g clipPath="url(#st-vaga-zebra)">
                      <path className="st-vaga__zebra st-vaga__zebra--hi" d={STRIPES} />
                      <path className="st-vaga__zebra" d={STRIPES} />
                    </g>
                    <rect className="st-vaga__zebra st-vaga__zebra--box st-vaga__zebra--hi" x="262" y="902" width="136" height="166" rx="5" />
                    <rect className="st-vaga__zebra st-vaga__zebra--box" x="262" y="902" width="136" height="166" rx="5" />
                  </g>
                )}
              </svg>

              <Bus place="left" />
              {/* versão nova: o carro novo já está na vaga */}
              {kind === 'updated' && <Bus place="center" />}
              <Bus place="right" />
            </div>
          </div>
          <div className="st-vaga__haze" />
          <div className="st-vaga__rim" />
        </div>
      </div>
    </div>
  );
}
