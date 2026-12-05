import { useEffect, useMemo, useState } from 'react';
import { useConnection, useControlClient, useNotify, useStudioState } from '../lib/use-control';
import type { Extension, SessionSummary, WindowCandidate } from '../lib/types';
import { formatDate, normalizeExtensions, normalizeSessions, normalizeWindows } from '../lib/normalize';
import { Icon } from '../lib/icons';

interface LibraryPaneProps {
  onOpenChat: () => void;
  onReplay: (sessionId: string) => void;
}

function presetLabel(extensions: Extension[], extensionId?: string, profileId?: string): string {
  if (!extensionId || !profileId) return '未知预设';
  const extension = extensions.find((item) => item.extension_id === extensionId);
  const profile = extension?.profiles.find((item) => item.profile_id === profileId);
  return [extension?.label ?? extensionId, profile?.label ?? profileId].join(' · ');
}

export function LibraryPane({ onOpenChat, onReplay }: LibraryPaneProps) {
  const client = useControlClient();
  const notify = useNotify();
  const connection = useConnection();
  const statePreset = useStudioState((state) => state.preset);
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const [extensions, setExtensions] = useState<Extension[]>([]);
  const [errors, setErrors] = useState<{ file: string; error: string }[]>([]);
  const [windows, setWindows] = useState<WindowCandidate[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [importPath, setImportPath] = useState('');
  const [launchPath, setLaunchPath] = useState('');
  const [selected, setSelected] = useState(statePreset);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const connected = connection === 'online';

  const refresh = async () => {
    if (!connected) return;
    setLoading(true);
    setFailure(null);
    const [presetResult, windowResult, sessionResult] = await Promise.allSettled([
      client.rpc<unknown>('list_presets', {}, { timeoutMs: 20_000 }),
      client.rpc<unknown>('list_windows', {}, { timeoutMs: 30_000 }),
      client.rpc<unknown>('list_sessions', {}, { timeoutMs: 20_000 }),
    ]);
    if (presetResult.status === 'fulfilled') {
      const library = normalizeExtensions(presetResult.value);
      setExtensions(library.extensions);
      setErrors(library.errors);
    } else {
      setFailure(presetResult.reason instanceof Error ? presetResult.reason.message : '读取预设失败');
    }
    if (windowResult.status === 'fulfilled') setWindows(normalizeWindows(windowResult.value));
    if (sessionResult.status === 'fulfilled') setSessions(normalizeSessions(sessionResult.value));
    setLoading(false);
  };

  useEffect(() => {
    void refresh();
    // The library intentionally refreshes when the trusted connection becomes usable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  useEffect(() => {
    setSelected(statePreset);
  }, [statePreset?.extension_id, statePreset?.profile_id]);

  const currentLabel = useMemo(() => {
    if (!statePreset) return '未绑定预设';
    return presetLabel(extensions, statePreset.extension_id, statePreset.profile_id);
  }, [extensions, statePreset]);

  const attach = async (window: WindowCandidate) => {
    if (!window.extension_id || !window.profile_id) {
      notify('这个窗口没有匹配的预设，请先导入或修正扩展。', 'error');
      return;
    }
    setBusy(`attach-${window.hwnd}`);
    setFailure(null);
    try {
      await client.rpc('attach_window', {
        hwnd: window.hwnd,
        extension_id: window.extension_id,
        profile_id: window.profile_id,
      }, { timeoutMs: 60_000 });
      notify(`已附加「${window.title}」并开始会话。`, 'success');
      onOpenChat();
    } catch (error) {
      const text = error instanceof Error ? error.message : '附加失败';
      setFailure(text);
      notify(text, 'error');
    } finally {
      setBusy(null);
    }
  };

  const selectPreset = async (extension: Extension, profileId: string) => {
    const next = { extension_id: extension.extension_id, profile_id: profileId };
    setSelected(next);
    setBusy('select');
    setFailure(null);
    try {
      const result = await client.rpc<Record<string, unknown>>('select_preset', next, { timeoutMs: 60_000 });
      const active = Boolean(result && (result as { session_id?: string }).session_id);
      notify(active ? '预设已切换，旧授权已作废并重新绑定。' : '已选用预设；附加窗口后开始会话。', 'success');
      await refresh();
    } catch (error) {
      const text = error instanceof Error ? error.message : '切换预设失败';
      setFailure(text);
      notify(text, 'error');
    } finally {
      setBusy(null);
    }
  };

  const importExtension = async () => {
    if (!importPath.trim()) return;
    setBusy('import');
    setFailure(null);
    try {
      const result = await client.rpc<Record<string, unknown>>('import_extension', { path: importPath.trim() }, { timeoutMs: 30_000 });
      const label = typeof result.label === 'string' ? result.label : typeof result.extension_id === 'string' ? result.extension_id : '扩展';
      setMessage(`已导入 ${label}`);
      setImportPath('');
      notify('扩展已导入，可立即选用其预设。', 'success');
      await refresh();
    } catch (error) {
      const text = error instanceof Error ? error.message : '导入失败';
      setFailure(text);
      notify(text, 'error');
    } finally {
      setBusy(null);
    }
  };

  const launch = async () => {
    if (!selected) {
      notify('请先选择一个预设。', 'error');
      return;
    }
    setBusy('launch');
    setFailure(null);
    try {
      await client.rpc('launch_game', { ...selected, ...(launchPath.trim() ? { path: launchPath.trim() } : {}) }, { timeoutMs: 60_000 });
      notify('已发送启动请求；窗口出现后重新扫描并附加。', 'success');
      await refresh();
    } catch (error) {
      const text = error instanceof Error ? error.message : '启动失败';
      setFailure(text);
      notify(text, 'error');
    } finally {
      setBusy(null);
    }
  };

  const finish = async () => {
    setBusy('finish');
    setFailure(null);
    try {
      await client.rpc('finish_session', {}, { timeoutMs: 300_000 });
      setConfirmFinish(false);
      notify('当前会话已结束并完成录像收尾。', 'success');
      await refresh();
    } catch (error) {
      const text = error instanceof Error ? error.message : '结束会话失败';
      setFailure(text);
      notify(text, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="pane" aria-label="游戏库与窗口绑定">
      <header className="pane-titlebar">
        <h2>游戏库与窗口绑定</h2>
        <span className={`pill-tag ${session ? 'green' : 'grey'}`}>{session ? '已附加' : '未附加'}</span>
      </header>
      <div className="pane-body stack">
        {!connected ? (
          <div className="notice warn">
            <Icon name="wifi" size={14} />
            <span>控制内核未连接，窗口扫描、预设导入与启动均不可用。</span>
          </div>
        ) : null}
        {failure ? <div className="notice error" role="alert">{failure}</div> : null}
        {message ? <div className="notice success">{message}</div> : null}

        {session && target ? (
          <article className="box">
            <div className="game-cover" aria-hidden="true" />
            <div className="box-pad">
              <div className="box-head">
                <h3>{target.title}</h3>
                <span className="pill-tag green">控制中</span>
              </div>
              <p className="mono" style={{ fontSize: 11 }}>
                PID {target.pid} · HWND 0x{target.hwnd.toString(16).toUpperCase()} · 会话 {session.slice(0, 8)}
              </p>
              <div className="kv-list">
                <div className="kv-tile"><small>当前预设</small><strong>{currentLabel}</strong></div>
                <div className="kv-tile"><small>启动来源</small><strong>{target.executable ?? '进程附加'}</strong></div>
              </div>
              <div className="btn-row">
                <button type="button" className="btn primary" onClick={onOpenChat}>返回协同任务</button>
                {confirmFinish ? (
                  <>
                    <button type="button" className="btn danger" disabled={busy !== null} onClick={() => void finish()}>
                      {busy === 'finish' ? '收尾中…' : '确认结束会话'}
                    </button>
                    <button type="button" className="btn" onClick={() => setConfirmFinish(false)}>取消</button>
                  </>
                ) : (
                  <button type="button" className="btn" onClick={() => setConfirmFinish(true)} disabled={busy !== null}>
                    结束会话
                  </button>
                )}
              </div>
              {confirmFinish ? <p className="muted" style={{ fontSize: 11 }}>结束会停止采集、授权与执行并完成录像收尾，之后可回放同局证据。</p> : null}
            </div>
          </article>
        ) : null}

        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3>已打开的窗口</h3>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="btn-xs" onClick={() => void refresh()} disabled={!connected || loading}>
                  <Icon name="refresh" size={12} className={loading ? 'spin' : undefined} /> 重检
                </button>
              </div>
            </div>
            {windows.length ? (
              <div className="stack" style={{ gap: 6 }}>
                {windows.map((window) => {
                  const key = `${window.hwnd}-${window.extension_id}-${window.profile_id}`;
                  const isCurrent = target?.hwnd === window.hwnd && target?.pid === window.pid;
                  return (
                    <div className="window-row" key={key}>
                      <span className="dot" style={{ color: isCurrent ? 'var(--green)' : 'var(--muted)' }} />
                      <div className="grow">
                        <strong>{window.title}</strong>
                        <small>
                          HWND 0x{window.hwnd.toString(16).toUpperCase()} · PID {window.pid} · {presetLabel(extensions, window.extension_id, window.profile_id)}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn-xs"
                        disabled={busy !== null || isCurrent}
                        onClick={() => void attach(window)}
                        title={isCurrent ? '当前已绑定此窗口' : '以该窗口匹配的预设附加并开始会话'}
                      >
                        {busy === `attach-${window.hwnd}` ? '附加中…' : isCurrent ? '已绑定' : '附加'}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty-block">
                <Icon name="monitor" size={18} />
                <strong>{loading ? '正在扫描窗口…' : '尚未发现匹配窗口'}</strong>
                <span>启动游戏或附加已打开的窗口后重新扫描。窗口匹配来自当前扩展预设的可执行文件与标题条件。</span>
              </div>
            )}
            <div className="field-row" style={{ marginTop: 4 }}>
              <label className="field">
                启动路径（可选，需与预设可执行文件匹配）
                <input value={launchPath} onChange={(event) => setLaunchPath(event.target.value)} placeholder="D:\Games\SamsaraRoom.exe" spellCheck={false} />
              </label>
              <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                <button type="button" className="btn" onClick={() => void launch()} disabled={!connected || !selected || busy !== null}>
                  <Icon name="play" size={13} /> 启动游戏
                </button>
              </div>
            </div>
          </div>
        </article>

        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3>声明式预设</h3>
              <span className="mono muted" style={{ fontSize: 11 }}>{extensions.length} 个扩展</span>
            </div>
            {extensions.length ? (
              <div className="stack" style={{ gap: 6 }}>
                {extensions.map((extension) => (
                  <div key={extension.extension_id} className="stack" style={{ gap: 5 }}>
                    <div className="box-head">
                      <h3 style={{ fontSize: 12 }}>{extension.label}</h3>
                      <span className="mono muted" style={{ fontSize: 10.5 }}>{extension.extension_id} · v{extension.version}</span>
                    </div>
                    {extension.profiles.map((profile) => {
                      const active = selected?.extension_id === extension.extension_id && selected.profile_id === profile.profile_id;
                      return (
                        <div className="preset-row" key={profile.profile_id} data-selected={active}>
                          <div className="grow">
                            <strong>{profile.label}</strong>
                            <small>{profile.profile_id}{profile.executable ? ` · ${profile.executable}` : ''}{profile.steam_app_id ? ` · Steam ${profile.steam_app_id}` : ''}</small>
                          </div>
                          <button
                            type="button"
                            className="btn-xs"
                            aria-pressed={active}
                            disabled={!connected || busy !== null}
                            onClick={() => void selectPreset(extension, profile.profile_id)}
                          >
                            {busy === 'select' && active ? '切换中…' : active ? '已选用' : '选用'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-block">
                <Icon name="grid" size={18} />
                <strong>{loading ? '正在读取预设…' : '没有可用扩展'}</strong>
                <span>导入符合 schema_version 1 的声明式扩展后即可在游戏库中选用。</span>
              </div>
            )}
            {errors.length ? (
              <div className="notice error" role="alert">
                <Icon name="alert" size={14} />
                <span>{errors.map((item) => `${item.file}: ${item.error}`).join('；')}</span>
              </div>
            ) : null}
            <div className="field-row">
              <label className="field">
                导入扩展 JSON 的绝对路径
                <input value={importPath} onChange={(event) => setImportPath(event.target.value)} placeholder="C:\Users\you\extensions\game.json" spellCheck={false} />
              </label>
              <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                <button type="button" className="btn" onClick={() => void importExtension()} disabled={!connected || !importPath.trim() || busy !== null}>
                  <Icon name="upload" size={13} /> 导入扩展
                </button>
              </div>
            </div>
            <p className="muted" style={{ fontSize: 11 }}>选用预设会先撤销旧授权并释放输入；已开始的任务不会改写历史录像。启动要求绝对路径且文件名与预设一致。</p>
          </div>
        </article>

        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3>历史会话</h3>
              <span className="mono muted" style={{ fontSize: 11 }}>{sessions.length} 条</span>
            </div>
            {sessions.length ? (
              <div className="stack" style={{ gap: 6 }}>
                {sessions.slice(0, 8).map((item) => (
                  <div className="session-row" key={item.id}>
                    <div>
                      <strong>{item.title}</strong>
                      <small className="mono">{formatDate(item.createdAt)} · {item.extension_id ?? '未知扩展'} · {item.id.slice(0, 8)}</small>
                    </div>
                    <button type="button" className="btn-xs" onClick={() => onReplay(item.id)} disabled={!connected}>
                      <Icon name="play" size={12} /> 回放
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-block">
                <Icon name="clock" size={18} />
                <strong>{loading ? '正在读取会话…' : '还没有历史会话'}</strong>
                <span>附加窗口并开始任务后，录像、决策和取证会保存在本机。</span>
              </div>
            )}
          </div>
        </article>
      </div>
    </section>
  );
}
