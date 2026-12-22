import { Fragment, useId } from 'react';
import { ArrowRight } from 'lucide-react';
import { BrandLogo } from '@/brand/brand-logo';
import type { StatusKind, StatusVariantProps } from '@/components/status/status-model';
import { StatusActionButton, StatusCopyButton, StatusShortcutLink } from '@/components/status/status-parts';
import './route-end.css';

/**
 * Desenho "Fim da rota" das telas de situação.
 *
 * Um cartão largo: à esquerda o título, a explicação e os botões; à direita um
 * painel com o caminho — o canal sai da origem, passa pela esfera da situação
 * (404, erro, nova versão) e termina no endereço que não existe (peça
 * tracejada) ou na peça da situação; os atalhos do perfil saem em ramal, como
 * peças em relevo, e o ramal acende no atalho sob o ponteiro.
 *
 * Componente de apresentação puro: nenhum texto próprio (tudo vem do modelo),
 * nenhum estado; botões, atalhos e "Copiar detalhes" saem de status-parts.tsx.
 * Classes sempre com o prefixo .st-rota (route-end.css).
 */

/* Geometria do painel, em décimos de em (o SVG usa as mesmas unidades no viewBox). */
const WIDTH = 400;
/** Altura do canal principal. */
const Y = 58;
/** Origem, esfera da situação e começo da peça final. */
const X0 = 40;
const XL = 166;
const XE = 230;
/** Fim da peça final. */
const XR = 372;
/** Colunas dos atalhos e o tamanho de cada peça. */
const COLS = [62, 224] as const;
const NODE_H = 40;
const rowY = (row: number) => 152 + row * 50;
const em = (units: number) => `${units / 10}em`;

type Tone = 'wait' | 'amber' | 'ready';
const TONE: Record<StatusKind, Tone> = { notFound: 'wait', error: 'amber', updated: 'ready' };

/* Endereço longo na peça final: reticências no meio (o começo e o fim continuam legíveis) e
   quebra de linha depois de "/", "?" e "&", nunca no meio de uma palavra. As letras por linha
   são uma conta conservadora (a fonte não é de largura fixa); o valor inteiro fica no title. */

/** A 404 mostra o endereço em até 3 linhas; o erro mostra a tela em até 2, depois do rótulo. */
const ADDRESS_LINES = 3;
const SCREEN_LINES = 2;
const PER_LINE = 23;

/** O endereço em pedaços que terminam num ponto de quebra ("/", "?", "&"). */
function pieces(text: string): string[] {
  return text.match(/[^/?&]*[/?&]|[^/?&]+$/g) ?? [text];
}

/** Quantas linhas os pedaços ocupam; `lead` são as letras já gastas na primeira (o rótulo). */
function linesFor(tokens: string[], lead: number): number {
  let lines = 1;
  let used = lead;
  for (const token of tokens) {
    const size = token.length;
    if (used + size <= PER_LINE) {
      used += size;
    } else if (size <= PER_LINE) {
      lines += 1;
      used = size;
    } else {
      // Pedaço maior que a linha: começa em linha nova e quebra onde der.
      if (used > 0) lines += 1;
      lines += Math.ceil(size / PER_LINE) - 1;
      used = size % PER_LINE || PER_LINE;
    }
  }
  return lines;
}

/** Reticências no meio, por contagem de letras: para o endereço que não tem onde quebrar. */
function middle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) * 0.55);
  return `${text.slice(0, head)}…${text.slice(-(max - 1 - head))}`;
}

interface Fitted {
  tokens: string[];
  /** Sem ponto de quebra que sirva: o texto quebra em qualquer letra. */
  loose: boolean;
}

/**
 * O endereço no espaço dado: inteiro, se couber; senão, os pedaços do começo e do fim que
 * couberem, com reticências entre eles (o máximo de letras, sem cortar pedaço nenhum).
 */
function fitPath(value: string, lines: number, lead = 0): Fitted {
  const all = pieces(value);
  if (linesFor(all, lead) <= lines) return { tokens: all, loose: false };

  // A barra inicial sozinha não conta como começo: fica pelo menos a primeira pasta.
  const minHead = (all[0]?.length ?? 0) <= 1 ? 2 : 1;
  let best: string[] | null = null;
  let bestSize = 0;
  for (let head = minHead; head < all.length; head += 1) {
    for (let tail = 1; head + tail < all.length; tail += 1) {
      const candidate = [...all.slice(0, head - 1), `${all[head - 1] ?? ''}…`, ...all.slice(all.length - tail)];
      const size = candidate.reduce((sum, token) => sum + token.length, 0);
      if (size > bestSize && linesFor(candidate, lead) <= lines) {
        best = candidate;
        bestSize = size;
      }
    }
  }
  if (best) return { tokens: best, loose: false };
  return { tokens: [middle(value, lines * PER_LINE - lead - 4)], loose: true };
}

/** Os pedaços com o ponto de quebra entre eles. */
function Breakable({ tokens }: { tokens: string[] }) {
  return (
    <>
      {tokens.map((token, index) => (
        // A lista não muda de ordem: o índice basta como chave.
        <Fragment key={index}>
          {token}
          <wbr />
        </Fragment>
      ))}
    </>
  );
}

export function RouteEnd({ model }: StatusVariantProps) {
  const { figure, trail, address, reference, actions, shortcuts } = model;
  const gid = `st-rota-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const tone = TONE[model.kind];

  const items = shortcuts.items.slice(0, 4);
  const rows = Math.ceil(items.length / 2);
  const last = rows ? rowY(rows - 1) : 0;
  const height = rows ? last + 44 : 116;

  /* Ramal neutro: sai da origem e passa pelas peças. */
  let branch = '';
  if (rows) {
    branch = `M${X0} ${Y}V${last - 8}Q${X0} ${last} ${X0 + 8} ${last}H70`;
    for (let row = 0; row < rows; row += 1) {
      if (row < rows - 1) branch += `M${X0} ${rowY(row)}H70`;
      if (items.length > row * 2 + 1) branch += `M200 ${rowY(row)}H236`;
    }
  }
  /* O trecho do ramal que leva a cada atalho (acende sob o ponteiro). */
  const feed = (index: number) => {
    const row = Math.floor(index / 2);
    const y = rowY(row);
    const down = row < rows - 1 ? `V${y}` : `V${y - 8}Q${X0} ${y} ${X0 + 8} ${y}`;
    return `M${X0} ${Y}${down}H${index % 2 ? 236 : 70}`;
  };

  const shownAddress = address ? fitPath(address.value, ADDRESS_LINES) : null;
  // O rótulo ("Tela") divide a primeira linha com o endereço.
  const shownScreen = reference ? fitPath(reference.screen, SCREEN_LINES, reference.screenLabel.length + 1) : null;

  const fade = XL + 20;
  const endBox = { left: em(XE), top: em(Y - 35), width: em(XR - XE), height: '7em' };

  return (
    <div className="st-rota">
      <main className="st-rota__card">
        <div className="st-rota__brand">
          <BrandLogo height={44} />
        </div>

        <div className="st-rota__body">
          <section className="st-rota__say">
            <h1 className="st-rota__title">{model.title}</h1>
            <p className="st-rota__text">{model.text}</p>

            {reference && (
              <div className="st-rota__ref">
                <div className="st-rota__ref-item">
                  <span className="st-rota__lb">{reference.codeLabel}</span>
                  <span className="st-rota__vl">{reference.code}</span>
                </div>
                <StatusCopyButton copy={reference.copy} className="st-rota__copy" iconSize={16} />
              </div>
            )}

            <div className="st-rota__actions">
              {actions.map((action) => (
                <StatusActionButton
                  key={action.id}
                  action={action}
                  className={`tp-btn ${action.primary ? 'tp-btn--primary' : 'tp-btn--ghost'} st-rota__btn`}
                />
              ))}
            </div>
          </section>

          <div className="st-rota__canvas" data-tone={tone} style={{ height: em(height) }}>
            <svg className="st-rota__lines" viewBox={`0 0 ${WIDTH} ${height}`} aria-hidden="true">
              {model.kind === 'notFound' && (
                <defs>
                  <linearGradient id={`${gid}-g`} gradientUnits="userSpaceOnUse" x1={fade} y1="0" x2={XE + 6} y2="0">
                    <stop offset="0" style={{ stopColor: 'var(--st-rota-groove)' }} />
                    <stop offset="1" style={{ stopColor: 'var(--st-rota-groove)', stopOpacity: 0 }} />
                  </linearGradient>
                  <linearGradient id={`${gid}-h`} gradientUnits="userSpaceOnUse" x1={fade} y1="0" x2={XE + 6} y2="0">
                    <stop offset="0" style={{ stopColor: 'var(--st-rota-groove-hi)' }} />
                    <stop offset="1" style={{ stopColor: 'var(--st-rota-groove-hi)', stopOpacity: 0 }} />
                  </linearGradient>
                  <linearGradient id={`${gid}-f`} gradientUnits="userSpaceOnUse" x1={fade} y1="0" x2={XE - 18} y2="0">
                    <stop offset="0" style={{ stopColor: 'var(--st-rota-c)' }} />
                    <stop offset="1" style={{ stopColor: 'var(--st-rota-c)', stopOpacity: 0 }} />
                  </linearGradient>
                </defs>
              )}

              {rows > 0 && (
                <>
                  <path className="st-rota__groove-hi" d={branch} />
                  <path className="st-rota__groove" d={branch} />
                  {items.map((shortcut, index) => (
                    <path key={shortcut.key} className="st-rota__feed" data-i={index} d={feed(index)} />
                  ))}
                </>
              )}

              {/* 404: o canal se desfaz antes de chegar, porque o destino não existe. */}
              {model.kind === 'notFound' && (
                <>
                  <path className="st-rota__groove-hi" d={`M${X0} ${Y}H${fade}`} />
                  <path className="st-rota__groove-hi" style={{ stroke: `url(#${gid}-h)` }} d={`M${fade} ${Y}H${XE + 6}`} />
                  <path className="st-rota__groove" d={`M${X0} ${Y}H${fade}`} />
                  <path className="st-rota__groove" style={{ stroke: `url(#${gid}-g)` }} d={`M${fade} ${Y}H${XE + 6}`} />
                  <path className="st-rota__halo" d={`M${X0} ${Y}H${XL}`} />
                  <path className="st-rota__fluid" d={`M${X0} ${Y}H${fade}`} />
                  <path className="st-rota__fluid" style={{ stroke: `url(#${gid}-f)` }} d={`M${fade} ${Y}H${XE - 18}`} />
                  <path className="st-rota__glint" d={`M${X0 + 14} ${Y}H${XL - 22}`} />
                </>
              )}

              {/* Erro: o canal chega inteiro, mas o fluxo para na esfera. */}
              {model.kind === 'error' && (
                <>
                  <path className="st-rota__groove-hi" d={`M${X0} ${Y}H${XE}`} />
                  <path className="st-rota__groove" d={`M${X0} ${Y}H${XE}`} />
                  <path className="st-rota__halo" d={`M${X0} ${Y}H${XL}`} />
                  <path className="st-rota__fluid" d={`M${X0} ${Y}H${XL}`} />
                </>
              )}

              {/* Nova versão: o fluxo passa e chega. */}
              {model.kind === 'updated' && (
                <>
                  <path className="st-rota__groove-hi" d={`M${X0} ${Y}H${XE}`} />
                  <path className="st-rota__groove" d={`M${X0} ${Y}H${XE}`} />
                  <path className="st-rota__halo" d={`M${X0} ${Y}H${XE}`} />
                  <path className="st-rota__fluid" d={`M${X0} ${Y}H${XE}`} />
                  <path className="st-rota__chev" d={`M${XE - 12} ${Y - 3.5}l4.5 3.5-4.5 3.5`} />
                  <path className="st-rota__glint" d={`M${X0 + 14} ${Y}H${XE - 14}`} />
                </>
              )}
            </svg>

            <span className="st-rota__orig" aria-hidden="true" style={{ left: em(X0), top: em(Y) }} />
            <p className="st-rota__tag st-rota__tag--on" style={{ left: em(X0 + 17), top: em(Y - 9) }}>
              <span>{trail.leaving}</span>
            </p>

            <span className="st-rota__lens" role="img" aria-label={figure.label} style={{ left: em(XL), top: em(Y) }}>
              {figure.type === 'code' ? (
                <b>{figure.text}</b>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  {figure.glyph === 'alert' ? (
                    <>
                      <path d="M12 6v8" />
                      <path d="M12 18h.01" />
                    </>
                  ) : (
                    <>
                      <path d="M20 11a8 8 0 1 0-2.3 6.3" />
                      <path d="M20 4.5V11h-6.5" />
                    </>
                  )}
                </svg>
              )}
            </span>

            {address ? (
              <p className="st-rota__ghost" style={endBox} title={address.value}>
                <span className="st-rota__lb">{trail.arriving}</span>
                <span className="st-rota__vl" data-wrap={shownAddress?.loose ? 'any' : 'word'}>
                  <Breakable tokens={shownAddress?.tokens ?? [address.value]} />
                </span>
              </p>
            ) : (
              <p className="st-rota__end" style={endBox}>
                <span className="st-rota__lb">{model.kicker}</span>
                <span className="st-rota__vl">{trail.arriving}</span>
                {reference && (
                  <span className="st-rota__sb" title={reference.screen} data-wrap={shownScreen?.loose ? 'any' : 'word'}>
                    {reference.screenLabel} <Breakable tokens={shownScreen?.tokens ?? [reference.screen]} />
                  </span>
                )}
              </p>
            )}

            {rows > 0 && (
              <nav aria-label={shortcuts.label}>
                <p className="st-rota__tag" style={{ left: em(COLS[0]), top: em(rowY(0) - 27) }}>
                  <span>{shortcuts.label}</span>
                </p>
                <ul className="st-rota__nodes">
                  {items.map((shortcut, index) => {
                    const Icon = shortcut.icon;
                    return (
                      <li
                        key={shortcut.key}
                        className="st-rota__slot"
                        data-i={index}
                        style={{ left: em(COLS[index % 2] ?? COLS[0]), top: em(rowY(Math.floor(index / 2)) - NODE_H / 2) }}
                      >
                        <StatusShortcutLink shortcut={shortcut} hard={shortcuts.hard} className="st-rota__node">
                          <span className="st-rota__orb">
                            <Icon size={16} strokeWidth={1.9} aria-hidden />
                          </span>
                          <span className="st-rota__nm">{shortcut.label}</span>
                          <ArrowRight className="st-rota__go" size={16} aria-hidden />
                        </StatusShortcutLink>
                      </li>
                    );
                  })}
                </ul>
              </nav>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
