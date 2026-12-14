import { WidgetFleetPicker } from '@/components/dashboard/fleet-picker';
import type { FleetGroup } from '@/lib/fleet-group';

/**
 * O recorte da frota nas telas (lote, tecnologia, classe, fabricante · modelo): o mesmo painel dos
 * cartões do Dashboard, no lugar dos antigos botões Todos / E8 / AR9. Sem a aba "Um carro" (as
 * tabelas já buscam o carro na coluna) e sem "Aplicar a todos os cartões".
 */
export function FleetGroupFilter({ value, onChange }: { value: FleetGroup | null; onChange: (g: FleetGroup | null) => void }) {
  return <WidgetFleetPicker vehicleId={null} group={value} carTab={false} onChange={({ group }) => onChange(group)} />;
}
