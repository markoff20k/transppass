import { useState } from 'react';
import { BRAND } from '@app/design-kit';
import { DOWNTIME_CAUSE_LABELS, DowntimeCause, VEHICLE_CLASS_LABELS, VEHICLE_STATUS_LABELS, VehicleClass, VehicleStatus, type WorkOrderStage, type WorkOrderStageKey } from '@app/shared';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode } from '@/components/ui/car-code';
import { brand } from '@/brand/brand';
import { BrandLogo, BrandMark } from '@/brand/brand-logo';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Drawer } from '@/components/ui/drawer';
import { Modal } from '@/components/ui/modal';
import { ActionTip, InfoTip } from '@/components/ui/info-tip';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { KpiConsoleDemo } from '@/components/ui/kpi-console-demo';
import { SituationPlate } from '@/components/queue/situation';

/** As placas de situação da oficina, na ordem das famílias: andando, aguardando, travado, retrabalho, pronto. */
const PLATE_DEMO: WorkOrderStageKey[] = [
  'IN_PROGRESS', 'IN_CLEANING', 'TO_START', 'AWAITING_TECH_CLOSE', 'AWAITING_INSPECTION', 'AWAITING_CLEANING',
  'NO_TASKS', 'BACALHAU', 'CLEANING_DAMAGE', 'REWORK', 'READY_TO_RELEASE',
];
/** Textos da referência que citam a cor e o logotipo: cada marca descreve a sua. */
const CSC = brand.id === 'csc';
const TINT = CSC ? 'verde-água' : 'laranja';

const plateStage = (key: WorkOrderStageKey): WorkOrderStage => ({ key, label: '', detail: null, tone: 'neutral', owner: null, action: null });

/**
 * Referência viva do design kit.
 *
 * Renderiza os componentes a partir do CSS de verdade, não de cópias. Uma
 * mudança no kit aparece aqui na hora — é o que impede a documentação de virar
 * ficção, que é o destino habitual de style guide mantido à mão.
 *
 * O tema e o contraste se trocam no header, como em qualquer outra tela.
 */
export function DesignKitPage() {
  const [panel, setPanel] = useState(false);
  const [dialog, setDialog] = useState(false);
  usePageHeader({
    eyebrow: 'Sistema',
    title: 'Design kit',
    description:
      `As duas cores vieram do logo da ${brand.name}. Tudo aqui é renderizado com o CSS que a aplicação usa.`,
  });

  return (
    <>
      {/* ---- Marca ---- */}
      <section className="tp-card">
        <h2>Marca</h2>
        <p className="tp-muted">
          {CSC
            ? 'O verde-água veio das setas do logotipo do Grupo CSC; o grafite é a estrutura do sistema (menu, cabeçalho e texto). A regra de uso é a proporção: o grafite estrutura, o verde-água pontua.'
            : 'Extraídas do logo, pixel a pixel: o grafite ocupa 2.631 px do arquivo e o laranja 272 px. Essa proporção é a regra de uso — o grafite estrutura, o laranja pontua.'}
        </p>
        <div className="swatch-grid">
          <Swatch name="Grafite" hex={BRAND.graphite} note={CSC ? 'Menu, cabeçalho e texto' : 'Monograma e wordmark · 90,6% da área'} />
          <Swatch name={brand.id === 'csc' ? 'Verde-água' : 'Laranja'} hex={brand.id === 'csc' ? brand.color : BRAND.orange} note={brand.id === 'csc' ? 'As setas do logotipo' : 'O ponto da figura · 9,4% da área'} />
        </div>

        <h3>Logo vetorial</h3>
        <p className="tp-muted">
          {CSC ? 'Composição provisória: o nome em texto e as duas setas desenhadas, até o logotipo oficial em vetor ser fornecido.' : 'Reconstruído da geometria medida no arquivo original.'} O grafite usa <code>currentColor</code>,
          então o mesmo desenho funciona sobre qualquer fundo. O {TINT} é fixo.
        </p>
        <div className="logo-specimens">
          <div className="logo-specimen logo-specimen--light">
            <BrandLogo height={48} />
          </div>
          <div className="logo-specimen logo-specimen--dark">
            <BrandLogo height={48} />
          </div>
          <div className="logo-specimen logo-specimen--brand">
            <BrandMark size={44} />
          </div>
        </div>

        <div className="tp-alert tp-alert--warning">
          <strong>A armadilha da marca {TINT}</strong>
          <p>
            Branco sobre <code>{brand.color}</code> dá {CSC ? '3,11:1' : '2,79:1'} — reprova em AA, inclusive no botão primário.{' '}
            {CSC ? 'Grafite 900' : 'Grafite 950'} sobre o mesmo {TINT} dá {CSC ? '5,01:1' : '6,45:1'}. Por isso existem três tokens que parecem o
            mesmo: <code>--color-brand</code> preenche, <code>--color-brand-text</code> escreve, e{' '}
            <code>--color-text-on-brand</code> vai sobre o {TINT} — nunca branco.
          </p>
        </div>
      </section>

      {/* ---- Render por classe ---- */}
      <section className="tp-card">
        <h2>O ônibus como produto — render por classe</h2>
        <p className="tp-muted">
          A carroceria muda com a classe operacional da Escala: comprimento, portas, eixos, ar-condicionado,
          baterias no teto e tomada de recarga nos elétricos, sanfona nos articulados. Só as rodas giram em linha.
        </p>
        <div className="bus-gallery bus-gallery--render">
          {Object.values(VehicleClass).map((cls) => (
            <div key={cls} className="bus-gallery__item">
              <BusRender vehicleClass={cls} status={cls === 'BASICO_12M' ? 'IN_LINE' : 'AVAILABLE'} code="759" prefix="81759" width={320} />
              <span className="tp-muted">{VEHICLE_CLASS_LABELS[cls]}</span>
              <code>{cls}</code>
            </div>
          ))}
        </div>
      </section>

      {/* ---- O ônibus ---- */}
      <section className="tp-card">
        <h2>O ônibus — um instrumento por estado</h2>
        <p className="tp-muted">
          O estado nunca pinta a carroceria: vira um instrumento. Asfalto e rodas correndo em linha, pisca-alerta
          quando espera, elevador com luz de trabalho na manutenção, lanterna vermelha piscando aguardando peça,
          scanner azul na inspeção, brilho e bolhas na lavagem, giroflex no socorro, luz de prontidão no pátio e
          cinza apagado fora de operação. O chip do card continua dizendo o estado com <code>prefers-reduced-motion</code>.
        </p>
        <div className="bus-gallery bus-gallery--render">
          {Object.values(VehicleStatus).map((status) => (
            <div key={status} className="bus-gallery__item">
              <BusRender vehicleClass="PADRON_13M" status={status} code="759" prefix="81759" width={320} />
              <span className="tp-muted">{VEHICLE_STATUS_LABELS[status]}</span>
              <code>{status}</code>
            </div>
          ))}
        </div>
      </section>

      {/* ---- Escalas ---- */}
      <section className="tp-card">
        <h2>Escalas</h2>
        <Ramp label={brand.id === 'csc' ? 'Verde-água' : 'Laranja'} prefix="tp-orange" steps={[...SCALE, 950]} anchor={500} />
        <Ramp label="Grafite" prefix="tp-graphite" steps={[...SCALE, 950]} anchor={700} />
        <Ramp label="Verde" prefix="tp-green" steps={SCALE} />
        <Ramp label="Âmbar" prefix="tp-amber" steps={SCALE} />
        <Ramp label="Vermelho" prefix="tp-red" steps={SCALE} />
        <Ramp label="Azul" prefix="tp-blue" steps={SCALE} />
      </section>

      {/* ---- Tokens semânticos ---- */}
      <section className="tp-card">
        <h2>Tokens semânticos</h2>
        <p className="tp-muted">
          Nenhum componente conhece "{TINT} 500"; ele conhece "cor da ação primária". É esta camada
          inteira que troca entre claro e escuro. Troque o tema no header e veja os quadrados mudarem.
        </p>
        <div className="token-grid">
          {SEMANTIC_TOKENS.map((group) => (
            <div key={group.title}>
              <h3>{group.title}</h3>
              <ul className="token-list">
                {group.tokens.map((t) => (
                  <li key={t}>
                    <span className="token-chip" style={{ background: `var(--${t})` }} />
                    <code>{t}</code>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      {/* ---- Tipografia ---- */}
      <section className="tp-card">
        <h2>Tipografia</h2>
        <p className="tp-muted">
          Barlow, auto-hospedada no pacote — sem CDN, funciona com a garagem offline. A linhagem da
          Barlow é a sinalização rodoviária. A condensada fica para títulos e o wordmark; a Plex Mono
          para prefixo, código e medição.
        </p>
        <div className="type-list">
          {TYPE_SCALE.map((t) => (
            <div key={t.token}>
              <span style={{ fontSize: `var(--${t.token})`, fontWeight: t.weight, fontFamily: t.family }}>
                {t.sample}
              </span>
              <code className="tp-muted">
                --{t.token} · {t.size} · {t.use}
              </code>
            </div>
          ))}
        </div>
      </section>

      {/* ---- Botões ---- */}
      <section className="tp-card">
        <h2>Botões</h2>
        <p className="tp-muted">
          {`A ação padrão é grafite. O ${TINT} fica para a ação principal da tela — no máximo uma por tela, senão deixa de significar alguma coisa. O amarelo é a oportunidade que pede ação agora (ex.: "Encaixar preventiva"). O texto dos botões é o cinza chumbo da ${brand.name} (#333433, o da barra do topo), um tom mais escuro no principal (#232423, para passar de 4,5:1 sobre o laranja), nunca preto; no tema escuro, secundário e discreto seguem o texto claro. O discreto já tem fundo cinza em repouso; no hover o ${TINT} clareia e o cinza escurece. Botão cuja ação não é óbvia ganha a dica no hover (ActionTip): o que o clique faz, antes de clicar.`}
        </p>
        <div className="tp-btn-group">
          <button type="button" className="tp-btn">Ação padrão</button>
          <button type="button" className="tp-btn tp-btn--primary">Ação principal</button>
          <ActionTip
            align="center"
            tip={
              <>
                <b>Encaixar preventiva</b>
                <span>Abre uma OS de preventiva (Revisão leve — 20.000 km, 4 tarefas) ligada à OS-2026-000009, que já está com o carro. O carro não para outra vez, e a previsão ganha ~2h30.</span>
                <span className="tp-muted">O clique abre a confirmação; nada muda antes dela.</span>
              </>
            }
          >
            <button type="button" className="tp-btn tp-btn--attention">Encaixar preventiva</button>
          </ActionTip>
          <button type="button" className="tp-btn tp-btn--secondary">Secundária</button>
          <button type="button" className="tp-btn tp-btn--ghost">Discreta</button>
          <button type="button" className="tp-btn tp-btn--danger">Destrutiva</button>
          <button type="button" className="tp-btn" disabled>Desabilitada</button>
          <button type="button" className="tp-btn tp-btn--sm">Pequena</button>
        </div>

        <h3>Alvos de chão</h3>
        <p className="tp-muted">
          Socorro, serviço, inspeção e limpeza. Mínimo de 48px de altura, texto de 16px: a operação é com
          uma mão e com luva.
        </p>
        <div className="tp-btn-group">
          <button type="button" className="tp-btn tp-btn--touch tp-btn--secondary">Cheguei</button>
          <button type="button" className="tp-btn tp-btn--touch tp-btn--secondary">Comecei</button>
          <button type="button" className="tp-btn tp-btn--touch tp-btn--primary">Terminei</button>
        </div>
      </section>

      {/* ---- Campos ---- */}
      <section className="tp-card">
        <h2>Campos</h2>
        <div className="tp-split">
          <div className="tp-stack">
            <div className="tp-field">
              <label className="tp-label" htmlFor="dk-1">Prefixo do carro</label>
              <input id="dk-1" className="tp-input" placeholder="81759" />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="dk-2">
                Motivo <span className="tp-label__required">obrigatório</span>
              </label>
              <select id="dk-2" className="tp-select">
                <option>SEG — Risco de segurança</option>
                <option>CONTR — Exigência contratual</option>
              </select>
              <span className="tp-help">Sem motivo, a fila não muda.</span>
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="dk-3">Leitura do odômetro</label>
              <input id="dk-3" className="tp-input tp-input--num" defaultValue="184320" aria-invalid="true" />
              <span className="tp-error">Delta de 5.240 km é inviável para um dia de operação</span>
            </div>
          </div>
          <div className="tp-stack">
            <h3>Escolha</h3>
            <label className="tp-radio-card"><input type="radio" name="dk-dest" defaultChecked /> Socorro em campo</label>
            <label className="tp-radio-card"><input type="radio" name="dk-dest" /> Recolher</label>
            <label className="tp-radio-card"><input type="radio" name="dk-dest" disabled /> Deferir (bloqueado por segurança)</label>
            <h3>Checklist</h3>
            <label className="tp-check"><input type="checkbox" defaultChecked /> Conferir tensão de carga</label>
            <label className="tp-check"><input type="checkbox" /> Testar acionamento</label>
          </div>
        </div>
      </section>

      {/* ---- Loader da marca ---- */}
      <section className="tp-card">
        <h2>Loader da marca</h2>
        <p className="tp-muted">
          {`Toda espera do sistema mostra o símbolo da ${brand.name} em movimento: ${CSC ? 'as duas setas acendem em sequência, da esquerda para a direita.' : 'o cometa laranja corre o contorno do P, a esfera respira e solta um halo.'} Tela cheia no boot e na troca de sessão; compacto dentro de páginas e cards. Com movimento reduzido, fica parado.`}
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 'var(--tp-space-4)', alignItems: 'center' }}>
          <BrandLoader size={84} wordmark label="Preparando a garagem" />
          <BrandLoader size={44} label="Carregando" />
          <div style={{ padding: 'var(--tp-space-4)', borderRadius: 'var(--tp-radius-lg)', background: 'var(--tp-graphite-900)', color: '#f4f4f2' }}>
            <BrandLoader size={56} />
          </div>
        </div>
      </section>

      {/* ---- Estados e etiquetas ---- */}
      <section className="tp-card">
        <h2>Estados do carro</h2>
        <p className="tp-muted">
          Os dez estados do painel se agrupam em quatro leituras operacionais. Dez cores ninguém decora;
          quatro todo mundo entende.
        </p>
        <div className="tp-row">
          <span className="tp-state tp-state--running">Rodando</span>
          <span className="tp-state tp-state--waiting">Esperando</span>
          <span className="tp-state tp-state--working">Em serviço</span>
          <span className="tp-state tp-state--stopped">Parado</span>
        </div>
        <h3>Etiquetas</h3>
        <div className="tp-row">
          <span className="tp-badge">Neutra</span>
          <span className="tp-badge tp-badge--success">Aprovada</span>
          <span className="tp-badge tp-badge--warning">Atenção</span>
          <span className="tp-badge tp-badge--danger">Segurança</span>
          <span className="tp-badge tp-badge--info">Em execução</span>
          <span className="tp-badge tp-badge--brand">Fast-track</span>
        </div>
        <h3>Cores de estado</h3>
        <p className="tp-muted">
          Vermelho só para o crítico (segurança, erro, ação destrutiva). Roxo para o que precisa de ação
          (atrasada, vencida). Âmbar para o que pede atenção (quase vencendo, no limite).
        </p>
        <div className="tp-row">
          <span className="tp-badge tp-badge--danger">Segurança</span>
          <span className="tp-badge tp-badge--pending">Atrasada</span>
          <span className="tp-badge tp-badge--warning">No limite</span>
        </div>
        <div className="tp-row">
          <span className="tp-error">Falta preencher</span>
          <span className="tp-pending-text">Previsão vencida</span>
        </div>
        <h3>Selo em duas linhas</h3>
        <p className="tp-muted">O tipo em cima e a situação embaixo, na cor da situação (OS na fila: tipo e prioridade).</p>
        <div className="tp-row">
          <span className="tp-badge tp-badge--stacked tp-badge--danger"><small>Corretiva</small><span>Segurança</span></span>
          <span className="tp-badge tp-badge--stacked tp-badge--warning"><small>Corretiva</small><span>Socorro/PAM</span></span>
          <span className="tp-badge tp-badge--stacked"><small>Corretiva</small><span>Normal</span></span>
          <span className="tp-badge tp-badge--stacked tp-badge--info"><small>Preventiva</small><span>Preventiva</span></span>
        </div>
        <h3>Placa de situação</h3>
        <p className="tp-muted">
          A situação do carro na oficina, em cor cheia e sempre na mesma coluna (Garagem / Fila e TV da oficina).
          Azul: tem gente trabalhando. Cinza: na vez de alguém. Amarelo: travado. Vermelho: retrabalho. Verde: pronto.
          A placa não é botão: não tem sombra nem reage ao mouse.
        </p>
        <div className="tp-row">
          {PLATE_DEMO.map((key) => <SituationPlate key={key} stage={plateStage(key)} />)}
        </div>
        <h3>Tolerância da preventiva</h3>
        <p className="tp-muted">
          Escala roxa própria, do mais claro ao mais forte. Nunca repete a cor de uma criticidade
          (Segurança vermelho, Socorro âmbar, Preventiva azul, Corretiva cinza), que aparece na mesma tela.
        </p>
        <div className="tp-row">
          <span className="tp-badge tp-badge--status tp-badge--tol-opportunity">Próximo ao prazo</span>
          <span className="tp-badge tp-badge--status tp-badge--tol-due">Dentro do prazo</span>
          <span className="tp-badge tp-badge--status tp-badge--tol-limit">Próximo do limite</span>
          <span className="tp-badge tp-badge--status tp-badge--tol-overdue">Vencida</span>
        </div>
      </section>

      {/* ---- Painéis, diálogos e dicas ---- */}
      <section className="tp-card">
        <h2>Painéis, diálogos e dicas</h2>
        <p className="tp-muted">
          Todo painel de edição abre centralizado, como janela; o diálogo curto (confirmar) também. A dica (i)
          abre no hover, no foco e no toque, e se desloca para caber na tela; o texto sublinhado pontilhado é
          dica em texto, para listas (as tarefas da preventiva).
        </p>
        <div className="tp-btn-group">
          <button type="button" className="tp-btn tp-btn--secondary" onClick={() => setPanel(true)}>Abrir painel</button>
          <button type="button" className="tp-btn tp-btn--secondary" onClick={() => setDialog(true)}>Abrir confirmação</button>
          <span className="tp-row" style={{ alignItems: 'center', gap: 6 }}>
            Falhas de segurança
            <InfoTip label="O que é Falhas de segurança" align="start" className="fleet-tip">
              <b>Falhas de segurança</b>
              <span>Quantos carros aguardando valeta têm falha de segurança.</span>
            </InfoTip>
          </span>
          <InfoTip label="Ver as tarefas" align="start" wide trigger="4 tarefas · ~2h30">
            <b>4 tarefas · ~2h30</b>
            <ol className="steps-tip__list">
              <li><span>Trocar o óleo do motor<small>Mecânica</small></span><span>45min</span></li>
              <li><span>Trocar o filtro de combustível<small>Mecânica</small></span><span>30min</span></li>
              <li><span>Inspecionar freios<small>Freios e ar</small></span><span>45min</span></li>
              <li><span>Conferir a iluminação<small>Elétrica</small></span><span>30min</span></li>
            </ol>
          </InfoTip>
        </div>
        <Drawer
          open={panel}
          onClose={() => setPanel(false)}
          eyebrow="Exemplo"
          title="Painel de edição"
          description="Sempre centralizado. Fecha no Esc, no véu e no X."
          footer={
            <>
              <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setPanel(false)}>Cancelar</button>
              <button type="button" className="tp-btn tp-btn--primary" onClick={() => setPanel(false)}>Salvar</button>
            </>
          }
        >
          <p className="tp-muted">O conteúdo do painel rola; o cabeçalho e o rodapé ficam.</p>
        </Drawer>
        <Modal
          open={dialog}
          onClose={() => setDialog(false)}
          title="Encaixar preventiva"
          description="Carro 80066 · Inspeção I — 7.500 km"
          footer={
            <>
              <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setDialog(false)}>Cancelar</button>
              <button type="button" className="tp-btn tp-btn--primary" onClick={() => setDialog(false)}>Encaixar na OS-2026-000004</button>
            </>
          }
        >
          <p className="tp-muted">Decisão curta: o que acontece, em poucas linhas, antes de confirmar.</p>
        </Modal>
      </section>

      {/* ---- Seção que recolhe ---- */}
      <CollapsibleCard
        id="kit.recolher"
        className="tp-card"
        headClassName="tp-card__head"
        label="Seção que recolhe"
        head={
          <div>
            <h3>Seção que recolhe</h3>
            <span className="chart__hint">toda seção com título recolhe; o botão fica sempre no canto de cima, à direita</span>
          </div>
        }
      >
        <p className="tp-muted">
          {`O estado fica salvo na conta. As leituras da ${brand.ia} começam recolhidas ("abra para ler") e só são pedidas quando a pessoa abre.`}
        </p>
      </CollapsibleCard>

      {/* ---- KPI e composição ---- */}
      <section className="tp-card">
        <h2>Indicadores e decomposição</h2>
        <KpiConsoleDemo />
        <h3>Decomposição da indisponibilidade</h3>
        <div className="tp-bar">
          {BREAKDOWN.map((b) => (
            <div key={b.cause} className={`tp-bar__seg cause-${b.cause.toLowerCase()}`} style={{ width: `${b.share}%` }} title={`${DOWNTIME_CAUSE_LABELS[b.cause]}: ${b.share}%`} />
          ))}
        </div>
        <ul className="tp-legend">
          {BREAKDOWN.map((b) => (
            <li key={b.cause}><i className={`tp-swatch cause-${b.cause.toLowerCase()}`} />{DOWNTIME_CAUSE_LABELS[b.cause]} — {b.share}%</li>
          ))}
        </ul>
      </section>

      {/* ---- Avisos e portões ---- */}
      <section className="tp-card">
        <h2>Avisos e portões</h2>
        <div className="tp-stack">
          <div className="tp-alert tp-alert--info">Previsão de retorno atualizada para 14:30.</div>
          <div className="tp-alert tp-alert--success">Carro 81759 liberado.</div>
          <div className="tp-alert tp-alert--warning">
            <strong>Falta para liberar:</strong>
            <ul><li>1 serviço sem inspeção: S02</li><li>A limpeza ainda não foi concluída</li></ul>
          </div>
          <div className="tp-alert tp-alert--danger">Falha de segurança (PNE-APU-01) não pode ser adiada.</div>
        </div>
        <h3>Portões</h3>
        <ul className="tp-gates">
          <li className="tp-gate tp-gate--open">Todos os serviços concluídos</li>
          <li className="tp-gate tp-gate--open">Todas as inspeções aprovadas</li>
          <li className="tp-gate">Limpeza concluída</li>
        </ul>
      </section>

      {/* ---- Tabela ---- */}
      <section className="tp-card">
        <h2>Tabela</h2>
        <div className="tp-table-wrap">
          <table className="tp-table">
            <thead><tr><th>Carro</th><th>Estado</th><th className="is-num">Km atual</th><th>Última leitura</th></tr></thead>
            <tbody>
              <tr><td className="is-strong"><CarCode code="759" prefix="81759" /></td><td><span className="tp-state tp-state--running">Em linha</span></td><td className="is-num">184.320</td><td className="tp-muted">há 1 dia</td></tr>
              <tr className="is-warning"><td className="is-strong"><CarCode code="761" prefix="81761" /></td><td><span className="tp-state tp-state--stopped">Aguardando peça</span></td><td className="is-num">312.045</td><td className="tp-error">há 5 dias</td></tr>
              <tr className="is-danger"><td className="is-strong"><CarCode code="105" prefix="80105" /></td><td><span className="tp-state tp-state--working">Em manutenção</span> <span className="tp-badge tp-badge--danger">Segurança</span></td><td className="is-num">241.870</td><td className="tp-muted">há 1 dia</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* ---- Regras ---- */}
      <section className="tp-card">
        <h2>O que o kit impõe</h2>
        <ul className="rules">
          <li><strong>Cor nunca é o único sinal.</strong> Toda linha marcada e todo segmento de barra vêm com texto ou etiqueta.</li>
          <li><strong>Alvo de chão tem 48px.</strong> Socorro, serviço, inspeção e limpeza são operados com uma mão e com luva.</li>
          <li><strong>Foco sempre visível.</strong> Anel {TINT} de contorno duplo, que funciona nos dois temas. Nunca remover.</li>
          <li><strong>Números alinham.</strong> <code>tabular-nums</code> em tabela e KPI — ler km em coluna desalinhada é erro real.</li>
          <li><strong>O escuro não é preto.</strong> Preto puro com texto branco vibra e cansa em turno de 8 horas.</li>
          <li><strong>Um {TINT} por tela.</strong> A ação padrão é grafite; o {TINT} é a ação principal daquela tela.</li>
          <li><strong>Responsivo é inegociável.</strong> Sidebar vira gaveta abaixo de 1024px; abaixo de 640px, tudo que é ação vira alvo de largura cheia.</li>
          <li><strong>Texto de botão é cinza chumbo.</strong> #333433, o mesmo cinza da barra do topo; no principal, sobre o laranja, um tom mais escuro (#232423); preto, nunca.</li>
          <li><strong>Painel é sempre centralizado.</strong> Nada de painel encostado na lateral.</li>
          <li><strong>Um selo por situação, uma cor por significado.</strong> Duas coisas diferentes na mesma tela nunca dividem a cor do selo.</li>
          <li><strong>Toda seção recolhe.</strong> O botão de recolher fica no mesmo lugar em todas as telas e larguras.</li>
          <li><strong>Carro em destaque leva o ônibus.</strong> Cartão de carro mostra a figura pela classe, tecnologia e estado.</li>
        </ul>
      </section>
    </>
  );
}

const SCALE = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900];

const BREAKDOWN: { cause: DowntimeCause; share: number }[] = [
  { cause: DowntimeCause.QUEUE, share: 34 },
  { cause: DowntimeCause.MATERIAL, share: 26 },
  { cause: DowntimeCause.EXECUTION, share: 22 },
  { cause: DowntimeCause.INSPECTION, share: 9 },
  { cause: DowntimeCause.CLEANING, share: 6 },
  { cause: DowntimeCause.RELEASE_WAIT, share: 3 },
];

const SEMANTIC_TOKENS = [
  { title: 'Superfície', tokens: ['color-bg', 'color-surface', 'color-surface-sunken', 'color-sidebar-bg'] },
  { title: 'Texto', tokens: ['color-text', 'color-text-secondary', 'color-text-muted', 'color-brand-text'] },
  { title: 'Marca e ação', tokens: ['color-brand', 'color-brand-hover', 'color-brand-contrast', 'color-btn-text', 'color-action', 'color-focus'] },
  { title: 'Semântico', tokens: ['color-success', 'color-warning', 'color-danger', 'color-info', 'color-tol-text'] },
  { title: 'Estado do carro', tokens: ['color-state-running', 'color-state-waiting', 'color-state-working', 'color-state-stopped'] },
  { title: 'Gráficos', tokens: ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'chart-6'] },
];

const TYPE_SCALE = [
  { token: 'tp-text-3xl', size: '36px', use: 'número de destaque', weight: 700, family: 'var(--tp-font-display)', sample: '8.420' },
  { token: 'tp-text-2xl', size: '28px', use: 'título de página · display', weight: 600, family: 'var(--tp-font-display)', sample: 'Painel da frota' },
  { token: 'tp-text-xl', size: '22px', use: 'título de seção', weight: 600, family: 'var(--tp-font-sans)', sample: 'Fila de manutenção' },
  { token: 'tp-text-md', size: '16px', use: 'corpo em tela de chão', weight: 400, family: 'var(--tp-font-sans)', sample: 'Alternador não carrega' },
  { token: 'tp-text-base', size: '14px', use: 'corpo', weight: 400, family: 'var(--tp-font-sans)', sample: 'Carro 81759 — ABC1D23' },
  { token: 'tp-text-sm', size: '13px', use: 'texto auxiliar', weight: 400, family: 'var(--tp-font-sans)', sample: 'Sem leitura há 5 dias' },
  { token: 'tp-text-xs', size: '12px', use: 'legenda · mono para código', weight: 500, family: 'var(--tp-font-mono)', sample: 'EV-2026-000142 · 184.320 km' },
  { token: 'tp-text-2xs', size: '11px', use: 'rótulo de tabela', weight: 600, family: 'var(--tp-font-sans)', sample: 'PREFIXO' },
];

function Swatch({ name, hex, note }: { name: string; hex: string; note: string }) {
  return (
    <div className="swatch">
      <div className="swatch__chip" style={{ background: hex }} />
      <div>
        <strong>{name}</strong>
        <code className="tp-muted">{hex}</code>
        <span className="tp-muted">{note}</span>
      </div>
    </div>
  );
}

function Ramp({ label, prefix, steps, anchor }: { label: string; prefix: string; steps: number[]; anchor?: number }) {
  return (
    <div className="ramp">
      <span className="ramp__label">{label}{anchor && <span className="tp-muted"> · {anchor} é a cor do logo</span>}</span>
      <div className="ramp__steps">
        {steps.map((step) => (
          <div key={step} className={`ramp__step${step === anchor ? ' is-anchor' : ''}`} title={`--${prefix}-${step}`}>
            <div style={{ background: `var(--${prefix}-${step})` }} />
            <code>{step}</code>
          </div>
        ))}
      </div>
    </div>
  );
}
