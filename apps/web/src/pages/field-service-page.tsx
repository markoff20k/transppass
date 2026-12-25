import { Link } from 'react-router-dom';
import { Tv } from 'lucide-react';
import { usePageHeader } from '@/components/shell/page-header.context';
import { FieldQueue } from '@/components/field-service/field-queue';

/**
 * RF-04 — tela do socorro, no padrão das filas do Almoxarifado e da Limpeza.
 *
 * O placar do topo conta os atendimentos em curso e filtra a fila; a tabela lista um carro
 * por linha, com a etapa do socorro (despacho → chegada → reparo → fim) na placa, o tempo
 * na rua e o próximo passo à direita. Clicar numa linha abre o painel do atendimento: a
 * linha do tempo, a estimativa do reparo, a viatura de apoio e o desfecho. Falha de
 * segurança não volta à linha (RF-05), e o painel já mostra isso desabilitando as opções.
 * O Modo TV (/socorro/tv) mostra a mesma fila em tela cheia.
 */
export function FieldServicePage() {
  usePageHeader({
    eyebrow: 'Operação',
    title: 'Socorro',
    description: 'Atendimento na rua: o PAM resolve em até 30 minutos; passou disso, vira Socorro sozinho. Cada etapa e o desfecho se registram em um clique.',
    actions: (
      <Link to="/socorro/tv" className="tp-btn tp-btn--secondary tp-btn--sm clean-tv-link">
        <Tv size={14} aria-hidden /> Modo TV
      </Link>
    ),
  });

  return <FieldQueue />;
}
