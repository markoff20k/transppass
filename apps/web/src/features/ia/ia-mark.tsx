import type { CSSProperties } from 'react';
import { brand } from '@/brand/brand';
import { VehicleClass, VehicleStatus } from '@app/shared';
import { BusRender } from '@/components/bus/bus-render';
import { IaOrb } from './ia-orb';

/**
 * O rosto da ia.Transppass em todo o sistema: a marca viva (IaOrb), a mesma do botão flutuante.
 * O nome IaBot ficou do robô antigo (o Tipê, trocado em 21/12/2026) para não mexer em cada tela;
 * `live` = lendo os dados, a forma e a luz aceleram.
 */
export function IaBot({ size = 32, live = false, className }: { size?: number; live?: boolean; className?: string }) {
  return (
    <span className={`ia-bot${live ? ' is-live' : ''}${className ? ` ${className}` : ''}`} style={{ '--ia-bot': `${size}px` } as CSSProperties} aria-hidden>
      <IaOrb size={size} live={live} />
    </span>
  );
}

/**
 * A abertura da conversa: a marca da ia.Transppass na garagem, com ônibus da frota passando
 * na rua atrás dela.
 */
export function IaScene() {
  return (
    <div className="ia-scene" aria-hidden>
      <span className="ia-scene__sun" />
      <div className="ia-scene__road">
        <span className="ia-scene__bus ia-scene__bus--a">
          <BusRender vehicleClass={VehicleClass.PADRON_13M} status={VehicleStatus.IN_LINE} width={118} title="" />
        </span>
        <span className="ia-scene__bus ia-scene__bus--b">
          <BusRender vehicleClass={VehicleClass.ARTICULADO_18M} status={VehicleStatus.IN_LINE} width={136} title="" />
        </span>
        <span className="ia-scene__bus ia-scene__bus--c">
          <BusRender vehicleClass={VehicleClass.EPADRON_13M} status={VehicleStatus.IN_LINE} width={118} title="" />
        </span>
        <span className="ia-scene__lane" />
      </div>
      <IaBot size={108} className="ia-scene__bot" />
      <span className="ia-scene__shadow" />
    </div>
  );
}

/** O nome da ia.Transppass como aparece na tela: sempre inteiro e sempre em laranja, para dar ênfase. */
export function IaName({ className }: { className?: string }) {
  return <b className={`ia-name${className ? ` ${className}` : ''}`}>{brand.ia}</b>;
}
