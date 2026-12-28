import { useState } from 'react';
import { InfoTip } from './info-tip';
import { Kpi, KpiRow, KpiRule } from './kpi-console';

/**
 * Vitrine do Console de indicadores (página /design): todos os materiais do
 * número, os arranjos por largura e os estados, com dados de exemplo. É a
 * referência de uso para quem migra uma tela e a tela de conferência do QA.
 */
export function KpiConsoleDemo() {
  const [on, setOn] = useState<string | null>('b');
  const pick = (k: string) => () => setOn(on === k ? null : k);
  const act = (k: string, label: string) => ({ action: { label, short: 'Ver', onClick: pick(k) }, selected: on === k });
  return (
    <div className="tp-stack" data-kpi-demo>
      <h3>Contagens com ação: lente acesa só no que pede atenção; o mais grave em destaque</h3>
      <KpiRow label="Exemplo: preventiva">
        <Kpi name="Janelas vencidas" value={32} tone="pending" reading="passaram do km da janela" readingExtra=" · 14 sem parada" {...act('a', 'Ver os 32 carros')}
          distribution={[{ tone: 'pending', value: 32, label: 'vencidas' }, { tone: 'warn', value: 66, label: 'a vencer' }, { tone: 'good', value: 340, label: 'no prazo' }, { tone: 'neutral', value: 18, label: 'sem janela' }]} />
        <Kpi name="Vencem em 1.000 km" value={66} tone="warn" reading="faltam até 1.000 km" readingExtra=" · 41 sem parada" {...act('b', 'Ver os 66 carros')} />
        <Kpi name="Paradas programadas" value={2} reading="próxima em 23/12" readingExtra=" · 1 sem kit" action={{ label: 'Ver as paradas', short: 'Ver', onClick: () => undefined }} />
        <Kpi name="Kits a separar" value={0} tone="warn" reading="peças da preventiva, na véspera da parada" status={{ label: 'Nada a separar', good: true }} />
      </KpiRow>

      <h3>Seis contagens</h3>
      <KpiRow label="Exemplo: garagem">
        <Kpi name="Aguardando valeta" value={7} reading="na fila da valeta" {...act('g1', 'Ver os 7 carros')} />
        <Kpi name="Em atendimento" value={12} tone="info" reading="serviço em andamento" {...act('g2', 'Ver os 12 carros')} />
        <Kpi name="Bacalhau" value={104} tone="warn" reading="parados por peça" {...act('g3', 'Ver os 104 carros')} />
        <Kpi name="Aguarda atuação" value={3} reading="carro segue rodando" {...act('g4', 'Ver os 3 carros')} />
        <Kpi name="Liberadas hoje" value={9} tone="good" reading="voltaram à linha" {...act('g5', 'Ver as 9 OS')} />
        <Kpi name="Falhas de segurança" value={1} tone="danger" reading="não volta à linha" readingExtra=" até resolver" {...act('g6', 'Ver o carro')} />
      </KpiRow>

      <h3>Oito medidas: número em tinta; a linha de função leva régua, variação ou ação</h3>
      <KpiRow label="Exemplo: indicadores">
        <Kpi name="MKBF" value="3.888" unit="km" reading={<><em data-d="good">+2,4%</em></>} readingExtra=" contra agosto" />
        <Kpi name="Km rodados" value="2.430.512" unit="km" reading={<em data-d="good">+1,1%</em>} readingExtra=" contra agosto" />
        <Kpi name="Quebras" value="625" reading={<em data-d="good">−16</em>} readingExtra=" contra agosto" action={{ label: 'Ver as 625 quebras', short: 'Ver', onClick: () => undefined }} />
        <Kpi name="OS liberadas" value="1.284" reading="41 por dia" />
        <Kpi name="Cumprimento de frota" value="97,8" unit="%" tone="good" reading="meta 97%" readingExtra=" · 0,8 pp acima"><KpiRule value={97.8} goal={97} min={90} /></Kpi>
        <Kpi name="Cumprimento de viagens" value="96,4" unit="%" tone="good" reading="meta 96%" readingExtra=" · 0,4 pp acima"><KpiRule value={96.4} goal={96} min={90} /></Kpi>
        <Kpi name="Viagens perdidas" value="1.912" tone="warn" reading={<em data-d="bad">+4,0%</em>} readingExtra=" contra agosto" />
        <Kpi name="Relógio acumulado" value="12 h 30" reading="indisponibilidade" />
      </KpiRow>

      <h3>Minimedidor: só quando o número é parte de um total do dado, ou um percentual contra a meta</h3>
      <KpiRow label="Exemplo: frota">
        <Kpi name="Frota" value={456} reading="398 diesel · 58 elétricos" />
        <Kpi name="Disponíveis" value={427} unit="de 456" tone="good" gauge={{ value: 427, total: 456 }} reading="em linha ou prontos no pátio" />
        <Kpi name="Disponibilidade" value="91,2" unit="%" tone="warn" gauge={{ value: 91.2, goal: 93 }} reading="meta 93%" readingExtra=" · faltam 1,8 pp" />
        <Kpi name="Odômetro atrasado" value={37} unit="de 456" tone="pending" gauge={{ value: 37, total: 456 }} reading="sem leitura há mais de 2 dias"
          tip={<InfoTip label="O que é odômetro atrasado" align="end"><b>Odômetro atrasado</b><span>Sem leitura de odômetro há mais de 2 dias.</span></InfoTip>} {...act('f4', 'Ver os 37 carros')} />
      </KpiRow>
      <KpiRow label="Exemplo: checklist">
        <Kpi name="Checados hoje" value={187} unit="de 220" tone="good" gauge={{ value: 187, total: 220 }} reading="85% da frota escalada" />
        <Kpi name="Com apontamento" value={0} unit="de 187" tone="warn" gauge={{ value: 0, total: 187 }} reading="nenhum apontamento" />
      </KpiRow>

      <h3>Carregando · atualizando · sem dados · zero · milhar</h3>
      <KpiRow loading label="Exemplo: carregando">
        <Kpi name="A" value={1} />
        <Kpi name="B" value={2} />
        <Kpi name="C" value={3} />
        <Kpi name="D" value={4} />
      </KpiRow>
      <KpiRow busy loadingLabel="Atualizando" label="Exemplo: atualizando">
        <Kpi name="Quebras" value={625} reading="no período anterior" />
        <Kpi name="MKBF" value="3.888" unit="km" reading="no período anterior" />
      </KpiRow>
      <KpiRow label="Exemplo: sem dados">
        <Kpi name="Quebras" value={null} />
        <Kpi name="MKBF" value={null} unit="km" />
        <Kpi name="Km rodados" value="0" unit="km" noData />
      </KpiRow>
      <KpiRow label="Exemplo: zero">
        <Kpi name="Kits a separar" value={0} tone="warn" reading="peças da preventiva, na véspera da parada" status={{ label: 'Nada a separar', good: true }} />
        <Kpi name="Falhas de segurança" value={0} tone="danger" reading="nenhuma em aberto" status={{ label: 'Tudo liberado', good: true }} />
        <Kpi name="Reservas na rua" value={0} reading="nenhuma reserva em linha" />
        <Kpi name="Relógio acumulado" value="0" unit="h" reading="nenhuma OS aberta" />
      </KpiRow>
      <KpiRow label="Exemplo: milhar" autoLead={false}>
        <Kpi name="Odômetro atrasado" value={128} tone="warn" reading="sem leitura há 3 dias" action={{ label: 'Ver os 128 carros', short: 'Ver', onClick: () => undefined }} />
        <Kpi name="OS liberadas" value={1284} reading="no mês" />
        <Kpi name="Itens com prazo vencido" value={124300} tone="pending" reading="em todas as garagens" />
      </KpiRow>

      <h3>Container estreito (drawer): as peças quebram em linhas de alturas iguais</h3>
      <div style={{ width: 420 }} data-kpi-narrow>
        <KpiRow label="Exemplo: drawer">
          <Kpi name="Janelas vencidas" value={32} tone="pending" reading="passaram do km" {...act('n1', 'Ver os 32 carros')} />
          <Kpi name="Vencem em 1.000 km" value={66} tone="warn" reading="faltam até 1.000 km" />
          <Kpi name="Paradas" value={2} reading="próxima em 23/12" />
          <Kpi name="Kits a separar" value={0} tone="warn" reading="peças da preventiva, na véspera da parada" />
          <Kpi name="Custo" value="R$ 12.430" reading="no mês" />
        </KpiRow>
      </div>
    </div>
  );
}
