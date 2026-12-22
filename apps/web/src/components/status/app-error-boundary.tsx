import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorScreen } from '@/components/status/error-screen';

interface State {
  error: unknown;
  failed: boolean;
}

/**
 * Última barreira: erro que escapa do roteador (sessão, tema, idioma, o próprio
 * roteador) cai aqui e mostra a tela de erro no lugar da página em branco.
 * Fica por fora de todos os provedores — a tela de erro não depende deles.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): State {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[erro inesperado]', error, info.componentStack);
  }

  render() {
    return this.state.failed ? <ErrorScreen error={this.state.error} /> : this.props.children;
  }
}
