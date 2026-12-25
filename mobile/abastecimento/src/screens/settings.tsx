import { useEffect, useState, useSyncExternalStore } from 'react';
import { CloudUpload, Lock, RefreshCw, Trash2, UserMinus } from 'lucide-react';
import { ApiError, currentServer, DEFAULT_SERVER } from '../lib/api';
import { UPLOAD_REFUSED, failureLine } from '../lib/link';
import { TransppassMark } from '../brand/transppass-logo';
import type { CachedSetup, DeviceUser } from '../lib/device';
import { dismiss, syncNow, type QueueState } from '../lib/sync';
import { onThemeChoice, setTheme, THEME_OPTIONS, themeChoice } from '../lib/theme';
import { ConnectionBlock } from './connection';
import { Button, Field, IconButton, Notice, Panel, Piece, Screen, Segmented, Sphere, State, TopBar, fmtDay, fmtTime, initials } from '../ui';
import './settings.css';

export function Settings({
  queue,
  setup,
  users,
  canEditServer,
  focus,
  onBack,
  onDiagnose,
  onRefreshSetup,
  onRemoveUser,
  onSaveServer,
}: {
  queue: QueueState;
  setup: CachedSetup | null;
  users: DeviceUser[];
  canEditServer: boolean;
  /** Veio do selo do cabeçalho sem estar "Online": a tela abre já na Conexão, com o diagnóstico a um toque. */
  focus?: 'connection' | null;
  onBack: () => void;
  /** Abre o diagnóstico de conexão. */
  onDiagnose: () => void;
  onRefreshSetup: () => Promise<void>;
  onRemoveUser: (u: DeviceUser) => void;
  onSaveServer: (url: string) => void;
}) {
  const [server, setServer] = useState(currentServer());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  /** Registro recusado com a confirmação de tirar da lista aberta (o envio some do celular de vez). */
  const [dropping, setDropping] = useState<string | null>(null);
  /** Pessoa com a confirmação de tirar do celular aberta (ela volta a entrar só com a senha e a internet). */
  const [removing, setRemoving] = useState<string | null>(null);
  // Aberta a confirmação, a tela rola até ela inteira ficar à vista: o aviso e as duas teclas.
  useEffect(() => {
    if (dropping || removing) document.querySelector('.st-confirm')?.scrollIntoView?.({ block: 'nearest' });
  }, [dropping, removing]);
  const theme = useSyncExternalStore(onThemeChoice, themeChoice);
  const n = queue.pending;
  const rejected = queue.rejected.length;
  // O servidor responde, mas recusou o envio (registro grande demais): a fila espera o ajuste do servidor.
  // Vale também durante a nova tentativa: a tela não pisca "Online" entre duas recusas.
  const stuck = queue.online && n > 0 ? queue.stuck : null;
  useEffect(() => {
    if (focus !== 'connection') return;
    // Só rola se a tecla "Diagnóstico completo" não estiver à vista (no tablet ela já está): rolar
    // uns poucos pixels só cortaria o título de cima debaixo do cabeçalho.
    const piece = document.querySelector('.st-connection');
    const body = piece?.closest('.screen__body');
    const key = piece?.querySelector('.cx-test');
    if (!piece || !body || !key) return;
    if (key.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom) return;
    piece.scrollIntoView?.({ block: 'start' });
  }, [focus]);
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
                  {dropping === r.id ? (
                    <div className="st-confirm">
                      <Notice inset tone="warn" title="Tirar este registro da lista?">
                        O abastecimento sai do celular de vez, com as fotos e as leituras, e não será enviado. Para entrar no consumo, ele precisa ser registrado outra vez.
                      </Notice>
                      <div className="st-confirm__keys">
                        <Button onClick={() => setDropping(null)}>Manter na lista</Button>
                        <Button
                          crit
                          icon={<Trash2 size={20} aria-hidden />}
                          ariaLabel={`Tirar da lista: ${r.label}`}
                          onClick={() => {
                            setDropping(null);
                            void dismiss(r.id);
                          }}
                        >
                          Tirar da lista
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button icon={<Trash2 size={20} aria-hidden />} onClick={() => setDropping(r.id)} ariaLabel={`Tirar da lista: ${r.label}`}>
                      Tirar da lista
                    </Button>
                  )}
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
                    {queue.syncing && stuck
                      ? 'Tentando novamente'
                      : queue.syncing
                        ? `Enviando ${n} ${n > 1 ? 'registros' : 'registro'}`
                        : stuck
                          ? `${n} ${n > 1 ? 'registros' : 'registro'} na fila: ${UPLOAD_REFUSED.title.charAt(0).toLowerCase()}${UPLOAD_REFUSED.title.slice(1)}.`
                          : `${n} ${n > 1 ? 'registros' : 'registro'} ${queue.link === 'online' ? 'na fila' : queue.link === 'no-network' ? 'esperando a internet' : 'esperando o servidor'}.`}
                  </State>
                  {lastSync && <span className="t-muted">{lastSync.trim()}</span>}
                </p>
                {stuck ? (
                  <p className="t-lead">
                    {n > 1
                      ? `Motivo: o primeiro registro é grande demais para o servidor. Os ${n} ficam guardados e são enviados sozinhos quando o servidor for ajustado. Avise o PCM da garagem.`
                      : `Motivo: ${UPLOAD_REFUSED.reason}. ${UPLOAD_REFUSED.advice}`}
                    {stuck.tries > 1 && ` Nova tentativa às ${fmtTime(new Date(stuck.at).toISOString())}: o servidor ainda recusa.`}
                  </p>
                ) : (
                  queue.lastError && queue.online && !queue.syncing && <p className="t-lead">Motivo: {queue.lastError}</p>
                )}
                {queue.syncing && !stuck && <i className="channel channel--busy st-channel" aria-hidden />}
                <Button full icon={<CloudUpload size={20} aria-hidden />} busy={queue.syncing} onClick={() => void syncNow({ force: true })}>
                  Enviar agora
                </Button>
              </>
            )}
          </div>
        </Piece>

        <Piece>
          <h2 className="t-head">Tema</h2>
          <Segmented label="Tema" value={theme} options={THEME_OPTIONS} onChange={(v) => void setTheme(v)} />
        </Piece>

        <Piece className="st-connection">
          <ConnectionBlock link={queue.link} checking={!queue.checked} stuck={stuck} onDiagnose={onDiagnose} />
        </Piece>

        <Piece>
          <div className="st-row">
            <div className="st-row__text">
              <h2 className="t-head">Lista de ônibus</h2>
              <p className="t-lead">{setup ? `${setup.data.vehicles.length} ônibus diesel, atualizada em ${fmtDay(setup.at)} às ${fmtTime(setup.at)}.` : 'Ainda não baixada.'}</p>
            </div>
            <IconButton
              raised
              label="Atualizar a lista de ônibus"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setMsg(null);
                try {
                  await onRefreshSetup();
                  setMsg({ text: 'Lista atualizada.', ok: true });
                } catch (err) {
                  const why = err instanceof ApiError && err.failure ? failureLine(err.failure, currentServer()).replace(/\.$/, '') : 'Não foi possível baixar';
                  setMsg({ text: `${why}: a lista continua a última baixada.`, ok: false });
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
              {busy ? <State tone="run">Baixando a lista</State> : <State tone={msg!.ok ? 'ok' : 'wait'}>{msg!.text}</State>}
            </p>
          )}
        </Piece>

        {canEditServer ? (
          <Piece>
            <h2 className="t-head">Servidor</h2>
            <Field label="Endereço do servidor" inputMode="text" big={false} value={server} onChange={setServer} hint={`Padrão: ${DEFAULT_SERVER}`} />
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
              {users.map((u) => {
                const first = u.name.split(/\s+/)[0];
                return (
                  <div key={u.userId} className="st-person-wrap">
                    <div className="st-person">
                      <Sphere>{initials(u.name)}</Sphere>
                      {/* Só o nome, como em "Quem vai abastecer?": é ele que identifica a pessoa neste celular. A tecla fica embaixo, e o nome usa a largura toda. */}
                      <div className="st-person__text">
                        <strong className="st-person__name">{u.name}</strong>
                        {removing !== u.userId && (
                          <Button icon={<UserMinus size={20} aria-hidden />} onClick={() => setRemoving(u.userId)} ariaLabel={`Tirar ${u.name} do celular`}>
                            Tirar do celular
                          </Button>
                        )}
                      </div>
                    </div>
                    {removing === u.userId && (
                      <div className="st-confirm">
                        <Notice inset tone="warn" title={`Tirar ${first} deste celular?`}>
                          Para voltar a abastecer aqui, {first} entra com <span className="st-nowrap">e-mail</span>, senha e internet. O que já foi registrado continua na fila e é enviado.
                        </Notice>
                        <div className="st-confirm__keys">
                          <Button onClick={() => setRemoving(null)}>Manter</Button>
                          <Button
                            crit
                            icon={<UserMinus size={20} aria-hidden />}
                            ariaLabel={`Tirar ${u.name} do celular`}
                            onClick={() => {
                              setRemoving(null);
                              onRemoveUser(u);
                            }}
                          >
                            Tirar do celular
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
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
