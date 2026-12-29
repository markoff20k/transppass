import type { ReactElement } from 'react';
import { createBrowserRouter, Navigate, type RouteObject } from 'react-router-dom';
import { brand } from '@/brand/brand';
import { PAUSED_PATHS } from '@/components/shell/nav';
import { ProtectedRoute } from '@/features/auth/protected-route';
import { AppShell } from '@/components/shell/app-shell';
import { DashboardPage } from '@/pages/dashboard-page';
import { AnalysisDeskPage } from '@/pages/analysis-desk-page';
import { LoginPage } from '@/pages/login-page';
import { FleetPanelPage } from '@/pages/fleet-panel-page';
import { OdometerEntryPage } from '@/pages/odometer-entry-page';
import { VehiclesPage } from '@/pages/vehicles-page';
import { CatalogPage } from '@/pages/catalog-page';
import { EventsPage } from '@/pages/events-page';
import { TriagePage } from '@/pages/triage-page';
import { GaragePage } from '@/pages/garage-page';
import { GarageTvPage } from '@/pages/garage-tv-page';
import { StationTvPage } from '@/pages/station-tv-page';
import { WorkOrderSheetPage } from '@/pages/work-order-sheet-page';
import { FieldServicePage } from '@/pages/field-service-page';
import { WorkOrdersPage } from '@/pages/work-orders-page';
import { WorkOrderPage } from '@/pages/work-order-page';
import { StockPage } from '@/pages/stock-page';
import { CleaningPage } from '@/pages/cleaning-page';
import { MetricsPage } from '@/pages/metrics-page';
import { ConsumptionPage } from '@/pages/consumption-page';
import { ConsumptionVehiclePage } from '@/pages/consumption-vehicle-page';
import { SchedulingPage } from '@/pages/scheduling-page';
import { OperationsPage } from '@/pages/operations-page';
import { DesignKitPage } from '@/pages/design-kit-page';
import { NotFoundPage } from '@/pages/not-found-page';
import { RouteErrorPage } from '@/pages/route-error-page';
import { ProfilePage } from '@/pages/profile-page';
import { UsersPage } from '@/pages/users-page';
import { PlansPage } from '@/pages/plans-page';
import { MaterialsPage } from '@/pages/materials-page';
import { TechniciansPage } from '@/pages/technicians-page';
import { DailyCheckPage } from '@/pages/daily-check-page';
import { DailyPage } from '@/pages/daily-page';
import { SuppliersPage } from '@/pages/suppliers-page';
import { PartsLabPage } from '@/pages/parts-lab-page';
import { AuditsPage } from '@/pages/audits-page';
import { ComponentsPage } from '@/pages/components-page';
import { VehiclePage } from '@/pages/vehicle-page';
import { ForgotPasswordPage, ResetPasswordPage } from '@/pages/password-pages';
import { FirstAccessPage } from '@/pages/first-access-page';

/**
 * Tela pausada pelo cliente (ajustes 6 e 11): o componente continua no projeto
 * e volta com uma linha em nav.ts; enquanto isso, quem abre o endereço cai no Dashboard.
 */
function screen(path: string, element: ReactElement) {
  return { path, element: PAUSED_PATHS.has(path) ? <Navigate to="/" replace /> : element };
}

const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  { path: '/esqueci-senha', element: <ForgotPasswordPage /> },
  { path: '/redefinir-senha', element: <ResetPasswordPage /> },
  {
    element: <ProtectedRoute />,
    children: [
      // Senha provisória: fora do shell, antes de qualquer tela
      { path: '/primeiro-acesso', element: <FirstAccessPage /> },
      // Garagem / Fila na TV da oficina: tela cheia, fora do menu
      { path: '/fila/tv', element: <GarageTvPage /> },
      { path: '/fila/mecanicos/tv', element: <GarageTvPage view="mecanicos" /> },
      // Almoxarifado e Limpeza na TV: a fila em tela cheia, com as ações na linha
      { path: '/estoque/tv', element: <StationTvPage view="almoxarifado" /> },
      { path: '/limpeza/tv', element: <StationTvPage view="limpeza" /> },
      { path: '/triagem/tv', element: <StationTvPage view="triagem" /> },
      { path: '/socorro/tv', element: <StationTvPage view="socorro" /> },
      // Ficha de serviço do mecânico: folha A4 para imprimir, fora do shell.
      { path: '/os/:id/ficha', element: <WorkOrderSheetPage /> },
      {
        element: <AppShell />,
        children: [
          // R0 — Fundacoes
          { path: '/', element: <DashboardPage /> },
          // Mesa de análise: a ia.Transppass em tela cheia (conversa + quadro)
          { path: '/mesa-de-analise', element: <AnalysisDeskPage /> },
          { path: '/frota', element: <FleetPanelPage /> },
          { path: '/frota/:id', element: <VehiclePage /> },
          screen('/daily', <DailyPage />),
          { path: '/checklist', element: <DailyCheckPage /> },
          { path: '/km', element: <OdometerEntryPage /> },
          { path: '/cadastros/frota', element: <VehiclesPage /> },
          { path: '/cadastros/catalogo', element: <CatalogPage /> },
          { path: '/cadastros/usuarios', element: <UsersPage /> },
          { path: '/cadastros/planos', element: <PlansPage /> },
          { path: '/cadastros/materiais', element: <MaterialsPage /> },
          { path: '/cadastros/tecnicos', element: <TechniciansPage /> },
          { path: '/cadastros/fornecedores', element: <SuppliersPage /> },
          screen('/qualidade-pecas', <PartsLabPage />),
          { path: '/auditorias', element: <AuditsPage /> },
          { path: '/componentes', element: <ComponentsPage /> },
          // R1 — Corretivo e execucao
          { path: '/eventos', element: <EventsPage /> },
          { path: '/triagem', element: <TriagePage /> },
          { path: '/fila', element: <GaragePage /> },
          { path: '/socorro', element: <FieldServicePage /> },
          { path: '/os', element: <WorkOrdersPage /> },
          { path: '/os/:id', element: <WorkOrderPage /> },
          { path: '/estoque', element: <StockPage /> },
          { path: '/limpeza', element: <CleaningPage /> },
          { path: '/indicadores', element: <MetricsPage /> },
          { path: '/consumo', element: <ConsumptionPage /> },
          { path: '/consumo/carro/:id', element: <ConsumptionVehiclePage /> },
          { path: '/design', element: <DesignKitPage /> },
          { path: '/perfil', element: <ProfilePage /> },
          // R2 — Preventiva e Plantao
          { path: '/preventiva', element: <SchedulingPage /> },
          { path: '/plantao', element: <OperationsPage /> },
        ],
      },
    ],
  },
  { path: '/404', element: <NotFoundPage /> },
  // Endereço inexistente: a tela aparece no próprio endereço, que ela mostra a quem digitou.
  { path: '*', element: <NotFoundPage /> },
];

// Raiz sem endereço: erro em qualquer tela (renderização, carga de dados ou de
// uma parte do sistema) mostra a tela de erro no lugar da página em branco.
// A marca CSC é a mesma árvore de rotas sob /csc: todo link e navegação interna fica dentro dela.
export const router = createBrowserRouter([{ errorElement: <RouteErrorPage />, children: routes }], brand.basename ? { basename: brand.basename } : undefined);
