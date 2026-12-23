import { useEffect, useRef, useState } from 'react';
import { TransppassMark } from './brand/transppass-logo';
import { alignBootToWindow, hideSystemSplash, readWindowFrame } from './lib/shell';
import { releaseBootTone, repaintAfterSplash, themeAtBoot } from './lib/theme';

/**
 * Abertura. O primeiro quadro é o mesmo da janela de abertura do Android (fundo liso do tema e
 * o símbolo no centro da janela, com 60 px de largura); só depois de ele estar desenhado a janela
 * do sistema sai, e então o anel acende, o nome sobe e o canal enche. Tudo em CSS (styles.css, 9).
 * Quando a janela do Android abriu em outro tom (data-tone), o primeiro quadro copia esse tom
 * e a passagem para o tema acontece junto com a animação, sem corte.
 */

let markLive: (at: number) => void = () => undefined;
const live = new Promise<number>((resolve) => {
  markLive = resolve;
});

/** Resolve quando a abertura já ficou `ms` na tela: evita que ela pisque em celular rápido. */
export const bootSeen = (ms = 900) => live.then((at) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms - (performance.now() - at)))));

export function Boot({ leaving }: { leaving?: boolean }) {
  const [isLive, setLive] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const frame = await readWindowFrame();
      alignBootToWindow(frame);
      const tone = themeAtBoot(frame);
      if (tone) root.current?.setAttribute('data-tone', tone);
      // Dois quadros: o primeiro aplica a posição, o segundo garante que ela já foi pintada.
      // Com teto de tempo: se o Android segurar os quadros enquanto a janela dele está por cima,
      // ela sai do mesmo jeito e o aplicativo não fica preso na abertura.
      await Promise.race([
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        new Promise<void>((resolve) => setTimeout(resolve, 300)),
      ]);
      await hideSystemSplash();
      // A saída da janela do Android repõe as barras do sistema (Android 12 em diante): pinta de novo.
      repaintAfterSplash();
      markLive(performance.now());
      if (alive) setLive(true);
    })();
    return () => {
      alive = false;
    };
  }, []);
  // O tom da janela sai depois de a abertura ficar viva: é aí que a passagem para o tema anima (styles.css, 9).
  useEffect(() => {
    if (!isLive) return;
    root.current?.removeAttribute('data-tone');
    releaseBootTone();
  }, [isLive]);
  return (
    <div ref={root} className={`boot${isLive ? ' is-live' : ''}${leaving ? ' is-leaving' : ''}`} role="img" aria-label={`Transppass · Abastecimento, versão ${__APP_VERSION__}`}>
      <div className="boot__glow" />
      <div className="boot__center">
        <svg className="boot__ring" viewBox="0 0 200 200" aria-hidden>
          <g className="boot__socket" fill="none" strokeWidth="11">
            <circle className="boot__socket-lip" cx="100" cy="101.2" r="92" />
            <circle className="boot__socket-cut" cx="100" cy="100" r="92" />
          </g>
          {/* Fios finos do encaixe: só aparecem no tema claro (como o disco atrás do símbolo, .boot__mark::before). */}
          <g className="boot__hair" fill="none" strokeWidth="1">
            <circle className="boot__socket-hair-1" cx="100" cy="100" r="97" />
            <circle className="boot__socket-hair-2" cx="100" cy="100" r="87" />
          </g>
          <circle className="boot__arc" cx="100" cy="100" r="92" fill="none" strokeWidth="3.5" strokeLinecap="round" transform="rotate(-90 100 100)" />
        </svg>
        <div className="boot__mark">
          <TransppassMark size={60} title="" />
        </div>
        <div className="boot__brand" aria-hidden>
          <b>TRANSPPASS</b>
          <span>Transporte de Passageiros</span>
        </div>
        <div className="boot__app" aria-hidden>
          <strong>Abastecimento</strong>
          <span className="boot__channel">
            <i />
          </span>
        </div>
      </div>
      <p className="boot__version" aria-hidden>
        Versão {__APP_VERSION__}
      </p>
    </div>
  );
}
