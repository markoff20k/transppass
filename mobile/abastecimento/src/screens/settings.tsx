import { useState } from 'react';
import { AlertTriangle, RefreshCw, Trash2 } from 'lucide-react';
import { currentServer, DEFAULT_SERVER } from '../lib/api';
import type { CachedSetup, DeviceUser } from '../lib/device';
import { dismiss, syncNow, type QueueState } from '../lib/sync';
import { Field, Screen, TopBar, fmtDay, fmtTime } from '../ui';

export function Settings({
  queue,
  setup,
  users,
  canEditServer,
  onBack,
  onRefreshSetup,
  onRemoveUser,
  onSaveServer,
}: {
  queue: QueueState;
  setup: CachedSetup | null;
  users: DeviceUser[];
  canEditServer: boolean;
  onBack: () => void;
  onRefreshSetup: () => Promise<void>;
  onRemoveUser: (u: DeviceUser) => void;
  onSaveServer: (url: string) => void;
}) {
  const [server, setServer] = useState(currentServer());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <Screen top={<TopBar eyebrow="Abastecimento" title="Ajustes" onBack={onBack} />}>
      <section className="card">
        <h2>Fila de envio</h2>
        <p className="muted">
          {queue.pending === 0 ? 'Tudo enviado.' : `${queue.pending} envio${queue.pending > 1 ? 's' : ''} esperando o sinal.`}
          {queue.lastSyncAt ? ` Último envio às ${fmtTime(new Date(queue.lastSyncAt).toISOString())}.` : ''}
        </p>
        {queue.lastError && queue.pending > 0 && <p className="muted">Motivo: {queue.lastError}</p>}
        <button type="button" className="btn btn--ghost" onClick={() => void syncNow()} disabled={queue.syncing}>
          <RefreshCw size={18} className={queue.syncing ? 'spin' : undefined} aria-hidden /> Enviar agora
        </button>
        {queue.rejected.map((r) => (
          <div key={r.id} className="rejected">
            <AlertTriangle size={18} aria-hidden />
            <span>
              <strong>{r.label}</strong>
              <span>Recusado: {r.error}</span>
            </span>
            <button type="button" className="icon-btn" aria-label="Tirar da lista" onClick={() => void dismiss(r.id)}>
              <Trash2 size={18} aria-hidden />
            </button>
          </div>
        ))}
      </section>

      <section className="card">
        <h2>Lista de carros</h2>
        <p className="muted">
          {setup ? `${setup.data.vehicles.length} carros diesel, atualizada em ${fmtDay(setup.at)} às ${fmtTime(setup.at)}.` : 'Ainda não baixada.'}
        </p>
        {msg && <p className="muted">{msg}</p>}
        <button
          type="button"
          className="btn btn--ghost"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setMsg(null);
            try {
              await onRefreshSetup();
              setMsg('Lista atualizada.');
            } catch {
              setMsg('Sem sinal: a lista continua a última baixada.');
            } finally {
              setBusy(false);
            }
          }}
        >
          <RefreshCw size={18} className={busy ? 'spin' : undefined} aria-hidden /> Atualizar a lista
        </button>
      </section>

      {users.length > 0 && (
        <section className="card">
          <h2>Abastecedores neste celular</h2>
          {users.map((u) => (
            <div key={u.userId} className="rejected rejected--plain">
              <span>
                <strong>{u.name}</strong>
                <span>{u.email}</span>
              </span>
              <button type="button" className="icon-btn" aria-label={`Tirar ${u.name} do celular`} onClick={() => onRemoveUser(u)}>
                <Trash2 size={18} aria-hidden />
              </button>
            </div>
          ))}
        </section>
      )}

      {canEditServer && (
        <section className="card">
          <h2>Servidor</h2>
          <Field label="Endereço da API" inputMode="text" big={false} value={server} onChange={setServer} hint={`Padrão: ${DEFAULT_SERVER}`} />
          <button type="button" className="btn btn--ghost" onClick={() => onSaveServer(server.trim() || DEFAULT_SERVER)}>
            Salvar o endereço
          </button>
        </section>
      )}
      <p className="muted center">Abastecimento · versão {__APP_VERSION__}</p>
    </Screen>
  );
}
