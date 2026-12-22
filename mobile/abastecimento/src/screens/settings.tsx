import { useState } from 'react';
import { CloudUpload, Lock, RefreshCw, Trash2, X } from 'lucide-react';
import { currentServer, DEFAULT_SERVER } from '../lib/api';
import { TransppassMark } from '../brand/transppass-logo';
import type { CachedSetup, DeviceUser } from '../lib/device';
import { dismiss, syncNow, type QueueState } from '../lib/sync';
import { Button, Field, IconButton, Notice, Panel, Piece, Screen, Sphere, State, TopBar, fmtDay, fmtTime, initials } from '../ui';
import './settings.css';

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
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const n = queue.pending;
  const rejected = queue.rejected.length;
  const lastSync = queue.lastSyncAt ? ` Último envio às ${fmtTime(new Date(queue.lastSyncAt).toISOString())}.` : '';
  return (
    <Screen top={<TopBar eyebrow="Abastecimento" title="Ajustes" onBack={onBack} />}>
      <Panel>
        <Piece>
          <h2 className="t-head">Fila de envio</h2>
          {rejected > 0 && (
            <Notice inset tone="crit" title={`${rejected} ${rejected === 1 ? 'registro recusado' : 'registros recusados'} pelo servidor.`}>
              {rejected === 1 ? 'Ele continua guardado' : 'Eles continuam guardados'} no celular até sair desta lista.
            </Notice>
          )}
          {queue.rejected.length > 0 && (
            <div className="rows st-rejected">
              {queue.rejected.map((r) => (
                <div key={r.id} className="st-reject">
                  <strong className="t-head">{r.label}</strong>
                  <span className="t-lead">Motivo: {r.error}</span>
                  <Button icon={<Trash2 size={20} aria-hidden />} onClick={() => void dismiss(r.id)} ariaLabel={`Tirar da lista: ${r.label}`}>
                    Tirar da lista
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className={rejected > 0 ? 'st-queue st-queue--after' : 'st-queue'}>
            {n === 0 ? (
              <p className="st-line">
                {rejected > 0 ? <State tone="wait">Nenhum outro registro na fila.</State> : <State tone="ok">Tudo enviado.</State>}
                {lastSync && <span className="t-muted">{lastSync.trim()}</span>}
              </p>
            ) : (
              <>
                <p className="st-line">
                  <State tone={queue.syncing ? 'run' : 'wait'}>
                    {queue.syncing
                      ? `Enviando ${n} ${n > 1 ? 'registros' : 'registro'}…`
                      : `${n} ${n > 1 ? 'registros' : 'registro'} ${queue.online ? 'na fila' : 'esperando o sinal'}.`}
                  </State>
                  {lastSync && <span className="t-muted">{lastSync.trim()}</span>}
                </p>
                {queue.lastError && queue.online && !queue.syncing && <p className="t-lead">Motivo: {queue.lastError}</p>}
                {queue.syncing && <i className="channel channel--busy st-channel" aria-hidden />}
                <Button full icon={<CloudUpload size={20} aria-hidden />} busy={queue.syncing} onClick={() => void syncNow()}>
                  Enviar agora
                </Button>
              </>
            )}
          </div>
        </Piece>

        <Piece>
          <div className="st-row">
            <div className="st-row__text">
              <h2 className="t-head">Lista de carros</h2>
              <p className="t-lead">{setup ? `${setup.data.vehicles.length} carros diesel, atualizada em ${fmtDay(setup.at)} às ${fmtTime(setup.at)}.` : 'Ainda não baixada.'}</p>
            </div>
            <IconButton
              raised
              label="Atualizar a lista de carros"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setMsg(null);
                try {
                  await onRefreshSetup();
                  setMsg({ text: 'Lista atualizada.', ok: true });
                } catch {
                  setMsg({ text: 'Sem sinal: a lista continua a última baixada.', ok: false });
                } finally {
                  setBusy(false);
                }
              }}
            >
              <RefreshCw size={22} className={busy ? 'spin' : undefined} aria-hidden />
            </IconButton>
          </div>
          {(busy || msg) && (
            <p className="st-line" role="status">
              {busy ? <State tone="run">Baixando a lista…</State> : <State tone={msg!.ok ? 'ok' : 'wait'}>{msg!.text}</State>}
            </p>
          )}
        </Piece>

        {canEditServer ? (
          <Piece>
            <h2 className="t-head">Servidor</h2>
            <Field label="Endereço da API" inputMode="text" big={false} value={server} onChange={setServer} hint={`Padrão: ${DEFAULT_SERVER}`} />
            <Button full onClick={() => onSaveServer(server.trim() || DEFAULT_SERVER)}>
              Salvar o endereço
            </Button>
          </Piece>
        ) : (
          <Piece>
            <div className="st-row">
              <div className="st-row__text">
                <h2 className="t-head">Servidor</h2>
                <p className="t-lead st-break">{currentServer()}</p>
                <p className="t-muted">Só muda com a fila vazia.</p>
              </div>
              <span className="st-lock" role="img" aria-label="Bloqueado">
                <Lock size={20} aria-hidden />
              </span>
            </div>
          </Piece>
        )}

        {users.length > 0 && (
          <Piece className="st-people">
            <h2 className="t-head">Abastecedores neste celular</h2>
            <div className="rows">
              {users.map((u) => (
                <div key={u.userId} className="st-person">
                  <Sphere>{initials(u.name)}</Sphere>
                  {/* Só o nome, como em "Quem vai abastecer?": é ele que identifica a pessoa neste celular. */}
                  <strong className="st-person__name">{u.name}</strong>
                  <IconButton raised label={`Tirar ${u.name} do celular`} onClick={() => onRemoveUser(u)}>
                    <X size={22} aria-hidden />
                  </IconButton>
                </div>
              ))}
            </div>
          </Piece>
        )}
      </Panel>
      <p className="st-about">
        <TransppassMark size={15} title="" />
        <span>
          <b>Abastecimento</b> · versão {__APP_VERSION__}
        </span>
      </p>
    </Screen>
  );
}
