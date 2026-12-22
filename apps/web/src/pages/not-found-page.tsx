import { useLocation, useNavigate } from 'react-router-dom';
import { brand } from '@/brand/brand';
import { BrandLoader } from '@/components/brand/brand-loader';
import { notFoundModel } from '@/components/status/status-model';
import { StatusScreen } from '@/components/status/status-screen';
import { useAuth } from '@/features/auth/use-auth';
import { useI18n } from '@/i18n/i18n.context';

/**
 * Há uma página do próprio sistema antes desta? Aba aberta direto no endereço
 * errado não tem para onde voltar, e "voltar" não pode sair do sistema.
 * A Navigation API só conta as páginas deste site; sem ela, vale o contador
 * do roteador (navegação dentro do app).
 */
function hasPreviousPage(): boolean {
  const nav = (window as { navigation?: { canGoBack?: boolean } }).navigation;
  if (typeof nav?.canGoBack === 'boolean') return nav.canGoBack;
  const idx = (window.history.state as { idx?: number } | null)?.idx;
  return typeof idx === 'number' && idx > 0;
}

/**
 * Endereço que não existe — tela inteira, fora do shell (vale também para quem
 * não entrou). Diz o que houve, mostra o endereço pedido e oferece a saída:
 * o início (ou o login, sem sessão), a página anterior e as telas do perfil.
 * Aqui fica o conteúdo; o desenho é sorteado pelo StatusScreen.
 */
export function NotFoundPage() {
  const { user, isLoading } = useAuth();
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();

  if (isLoading) return <BrandLoader fullscreen wordmark size={104} label={t.notFound.loading} />;

  const model = notFoundModel({
    t,
    role: user?.role,
    // O roteador entrega o caminho sem o prefixo da marca: o endereço mostrado é o que a pessoa digitou.
    address: `${brand.basename}${location.pathname}${location.search}`,
    canGoBack: hasPreviousPage(),
    goBack: () => void navigate(-1),
  });

  // De uma 404 para outra (voltar/avançar do navegador) a rota '*' continua montada: a chave
  // remonta a tela a cada endereço, e o desenho é sorteado de novo. (Só a chave do roteador não
  // basta: entradas do histórico que não nasceram no roteador têm todas a mesma chave.)
  return <StatusScreen key={`${location.key}:${location.pathname}${location.search}`} model={model} />;
}
