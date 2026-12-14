import { ChevronDown, GripVertical } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { BrandLoader } from '@/components/brand/brand-loader';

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
 * dos reais (anel, trilho de seis etapas, três números, últimos eventos,
 * grade de carros), com o brilho de carregamento no lugar dos dados. Nada
 * muda de lugar quando o dado entra. A seção de indicadores não depende dele
 * e carrega sozinha ao mesmo tempo.
 */
export function DashboardSkeleton() {
  const { t } = useI18n();
  // Seis etapas no trilho e o Bacalhau pendurado sob a Oficina, como no fluxo real.
  const stages = ['triage', 'field', 'queue', 'shop', 'cleaning', 'release'] as const;
  return (
    <div className="dash-skel" aria-busy="true" aria-label={t.dash.loading}>
      {/* Fluxo da garagem agora */}
      <section className="dash-hero dash-glass dash-skel__card">
        <div className="ccard__head dash-skel__head">
          <Grip />
          <div>
            <h3>{t.dash.flowTitle}</h3>
            <span className="chart__hint">{t.dash.flowHint}</span>
          </div>
          <span className="dash-skel__chips">
            <i className="skel skel--chip" style={{ width: 76 }} />
            <i className="skel skel--chip" style={{ width: 84 }} />
            <i className="skel skel--chip" style={{ width: 104 }} />
            <i className="skel skel--chip" style={{ width: 72 }} />
          </span>
          <Toggle />
        </div>
        <div className="dash-hero__grid dash-skel__hero">
          <div className="dash-gauge">
            <div className="dash-skel__ring">
              <span className="dash-skel__ring-inner">
                <i className="skel skel--bar" style={{ width: 84, height: 30 }} />
                <i className="skel skel--bar" style={{ width: 96, height: 10 }} />
              </span>
            </div>
            <i className="skel skel--bar" style={{ width: 150, height: 12 }} />
            <i className="skel skel--bar" style={{ width: 118, height: 10 }} />
          </div>
          <div className="dash-flow-wrap">
            <ol className="dash-flow dash-skel__flow" aria-hidden>
              {stages.map((s) => (
                <li key={s} className="dash-flow__stage">
                  <i className="skel dash-skel__node" />
                  <span className="dash-skel__stage">{t.dash.stages[s]}</span>
                </li>
              ))}
              <li className="dash-flow__stage dash-flow__stage--branch">
                <span className="dash-flow__branch">
                  <span>{t.dash.flowBranch}</span>
                </span>
                <i className="skel dash-skel__node" />
                <span className="dash-skel__stage">{t.dash.stages.part}</span>
              </li>
            </ol>
            <div className="dash-skel__center">
              <BrandLoader size={34} label={t.dash.loading.replace(/…$/, '')} />
            </div>
            <div className="status-summary">
              <i className="skel skel--bar" style={{ height: 10, width: '100%' }} />
              <div className="dash-skel__legend">
                {[0, 1, 2, 3].map((i) => (
                  <i key={i} className="skel skel--bar" style={{ height: 12, width: 72 + (i % 2) * 20 }} />
                ))}
              </div>
            </div>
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
          <span className="dash-skel__chips">
            {[64, 92, 96, 100, 82].map((w, i) => (
              <i key={i} className="skel skel--chip" style={{ width: w }} />
            ))}
          </span>
          <Toggle />
        </div>
        <div className="bus-grid dash-skel__grid">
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
