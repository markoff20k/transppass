import { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Tv } from 'lucide-react';
import { usePageHeader } from '@/components/shell/page-header.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { PreventiveJoinSection } from '@/components/queue/preventive-join';
import { GarageSheet } from '@/components/queue/garage-sheet';
import { MechanicsSheet } from '@/components/garage/mechanics-sheet';
import { DayPlanCard, RepeatFailuresCard } from '@/components/garage/workshop-advice';

type GarageTab = 'garagem' | 'mecanicos';

const TABS: { key: GarageTab; label: string; description: string; tv: string }[] = [
  {
    key: 'garagem',
    label: 'Garagem',
    description: 'As fichas abertas na oficina. Marque a caixinha para mudar o status do carro; toda ação é confirmada com o PIN do Líder.',
    tv: '/fila/tv',
  },
  {
    key: 'mecanicos',
    label: 'Mecânicos',
    description: 'A alocação dos mecânicos: quem está em qual carro e serviço, desde quando, quem está livre e a carga do dia.',
    tv: '/fila/mecanicos/tv',
  },
];

/**
 * Garagem: a planilha das fichas (a tela da oficina, com as caixinhas O A B L) e a alocação dos
 * mecânicos. Cada aba tem o seu Modo TV. A aba escolhida fica salva na conta.
 */
export function GaragePage() {
  const [saved, setTab] = useUiState<GarageTab>('garagem.aba', 'garagem');
  // Atalho de outra tela (?aba=garagem, ?aba=mecanicos) abre a aba pedida, não a última usada:
  // o número da Fila no Dashboard sempre cai nas fichas. A aba pedida passa a ser a salva.
  const [params, setParams] = useSearchParams();
  const asked = TABS.find((t) => t.key === params.get('aba'))?.key;
  useEffect(() => {
    if (!asked) return;
    if (asked !== saved) setTab(asked);
    setParams(
      (p) => {
        p.delete('aba');
        return p;
      },
      { replace: true },
    );
  }, [asked, saved, setTab, setParams]);
  // Valor salvo de uma versão antiga da tela ("atual", "planilha", "etapas") cai na Garagem.
  const tab = TABS.find((t) => t.key === (asked ?? saved)) ?? TABS[0]!;

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Garagem',
    description: tab.description,
    actions: (
      <>
        <div className="tp-segmented" role="radiogroup" aria-label="Visão da garagem">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="radio"
              aria-checked={tab.key === t.key}
              className={`tp-segmented__item${tab.key === t.key ? ' is-active' : ''}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
        {/* A TV da oficina: tela cheia, letra grande, tudo numa página; cada aba tem a sua. */}
        <Link to={tab.tv} className="tp-btn tp-btn--secondary tp-btn--sm">
          <Tv size={14} /> Modo TV
        </Link>
      </>
    ),
  });

  return (
    <div className="gx-body">
      {tab.key === 'garagem' ? (
        <>
          {/* O plano do dia: os carros que voltam à rua hoje, em ordem, com a meta de horário. */}
          <DayPlanCard />
          {/* Carro na oficina com a preventiva na tolerância: a hora de encaixar é antes de o serviço acabar. */}
          <PreventiveJoinSection place="fila" hideEmpty />
          <GarageSheet mode="planilha" />
          {/* A mesma falha voltando no mesmo carro: o serviço anterior não resolveu. */}
          <RepeatFailuresCard />
        </>
      ) : (
        <MechanicsSheet />
      )}
    </div>
  );
}
