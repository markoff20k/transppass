import { ChevronDown, GripVertical } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { BrandLoader } from '@/components/brand/brand-loader';
// O esqueleto do fluxo usa as medidas do cartão real.
import '@/components/dashboard/garage-flow/garage-flow.css';

/** Alça e botão de recolher no mesmo lugar dos cartões reais: o cabeçalho não pula quando o dado entra. */
const Grip = () => (
  <span className="sortable__grip dash-skel__ghost" aria-hidden>
    <GripVertical size={16} />
  </span>
);
const Toggle = () => (
  <span className="tp-btn tp-btn--ghost tp-btn--sm ccard__toggle dash-skel__ghost" aria-hidden>
    <ChevronDown size={16} />
  </span>
);

/**
 * Esqueleto da seção "Agora" do Dashboard enquanto a consulta principal não
 * chega: os cartões com o mesmo vidro, os mesmos títulos e a mesma geometria
 * dos reais (painel do fluxo, três números, últimos eventos, grade de
 * carros), com o brilho de carregamento no lugar dos dados. Nada
 * muda de lugar quando o dado entra. A seção de indicadores não depende dele
 * e carrega sozinha ao mesmo tempo.
 */
export function DashboardSkeleton() {
  const { t } = useI18n();
  return (
    <div className="dash-skel" aria-busy="true" aria-label={t.dash.loading}>
      {/* Fluxo da garagem agora */}
      <section className="dash-hero dash-glass gfx-card dash-skel__card">
        <div className="ccard__head gfx-head dash-skel__head">
          <Grip />
          <div>
            <h3>{t.dash.flowTitle}</h3>
            <span className="chart__hint">{t.dash.flowHint}</span>
          </div>
          {/* A legenda no lugar da real (ao lado do título; no cartão estreito, abaixo da dica), com seis itens. */}
          <span className="gfx-legend" aria-hidden>
            {[74, 76, 150, 56, 110, 84].map((w, i) => (
              <i key={i} className="skel skel--bar" style={{ width: w }} />
            ))}
          </span>
          <Toggle />
        </div>
        <div className="gfx-skel">
          <i className="skel gfx-skel__lead" />
          <div className="gfx-skel__panel">
            <BrandLoader size={34} label={t.dash.loading.replace(/…$/, '')} />
          </div>
          <div className="gfx-skel__foot">
            <i className="skel skel--bar" style={{ height: 10, width: '100%' }} />
            <span>
              {[0, 1, 2, 3].map((i) => (
                <i key={i} className="skel skel--bar" style={{ height: 12, width: 72 + (i % 2) * 20 }} />
              ))}
            </span>
          </div>
        </div>
      </section>

      {/* Indicadores de agora */}
      <section className="dash-kpis dash-glass dash-skel__card">
        <div className="ccard__head dash-skel__head">
          <Grip />
          <div>
            <h3>{t.dash.kpisTitle}</h3>
            <span className="chart__hint">{t.dash.kpisHint}</span>
          </div>
          <Toggle />
        </div>
        <div className="dash-kpis__grid">
          {[t.dash.mkbfMonth, t.dash.inQueue, t.dash.openWo].map((label) => (
            <div key={label} className="dash-kpi dash-skel__kpi">
              <span className="tp-kpi__label">{label}</span>
              <i className="skel skel--bar" style={{ width: '55%', height: 28, marginTop: 6 }} />
              <i className="skel skel--bar" style={{ width: '80%', height: 11 }} />
              <i className="skel skel--bar" style={{ width: '60%', height: 11 }} />
            </div>
          ))}
        </div>
      </section>

      {/* Últimos eventos */}
      <section className="tp-card dash-glass dash-recent dash-skel__card">
        <div className="ccard__head dash-skel__head">
          <Grip />
          <div>
            <h3>{t.dash.recentEvents}</h3>
            <span className="chart__hint">{t.dash.recentHint}</span>
          </div>
          <Toggle />
        </div>
        <div className="recent-now">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="recent-now__item dash-skel__kpi">
              <i className="skel skel--bar" style={{ width: '45%', height: 12 }} />
              <i className="skel skel--bar" style={{ width: '90%', height: 10 }} />
            </div>
          ))}
        </div>
      </section>

      {/* A frota agora */}
      <section className="tp-card dash-glass dash-fleet dash-skel__card">
        <div className="ccard__head dash-skel__head">
          <Grip />
          <div>
            <h3>{t.dash.fleetNow}</h3>
            <span className="chart__hint">{t.dash.fleetNowHintBig}</span>
          </div>
          {/* As duas fileiras da barra real: etapas em cima; atrasados, busca e "Ver todos" embaixo. */}
          <span className="fx-tools" aria-hidden>
            {/* O mesmo trilho da legenda real, com uma peça por etapa: quebra em duas fileiras onde a real quebra (1280 com o menu aberto). */}
            <span className="tp-segmented fx-legend">
              {[69, 87, 87, 127, 82, 93, 92, 89, 97, 135].map((w, i) => (
                <i key={i} className="skel dash-skel__seg" style={{ width: w }} />
              ))}
            </span>
            <span className="fx-toolrow">
              <i className="skel skel--chip dash-skel__row" style={{ width: 114 }} />
              <i className="skel skel--chip" style={{ width: 200, height: 28, marginLeft: 'auto' }} />
              <i className="skel skel--chip" style={{ width: 76, height: 28 }} />
            </span>
          </span>
          <Toggle />
        </div>
        <div className="fx-grid-cards">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="bus-card dash-skel__bus">
              <i className="skel dash-skel__bus-pic" />
              <span className="dash-skel__bus-row">
                <i className="skel skel--bar" style={{ width: 36, height: 12 }} />
                <i className="skel skel--bar" style={{ width: 56, height: 10 }} />
              </span>
              <i className="skel skel--bar" style={{ width: 70, height: 10 }} />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
