import { useEffect, useState } from 'react';
import { useConnection, useControlClient, useNotify, useStudioState } from '../lib/use-control';
import type { Extension, Profile, SessionSummary, WindowCandidate } from '../lib/types';
import { formatDate, normalizeExtensions, normalizeSessions, normalizeWindows } from '../lib/normalize';
import { Icon } from '../lib/icons';

interface LibraryPaneProps {
  onOpenChat: () => void;
  onReplay: (sessionId: string) => void;
}

function windowId(window: { hwnd: number; pid: number }) {
  return `HWND 0x${window.hwnd.toString(16).toUpperCase()} · PID ${window.pid}`;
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
  const [failure, setFailure] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [launchPaths, setLaunchPaths] = useState<Record<string, string>>({});
  const [profileChoices, setProfileChoices] = useState<Record<string, string>>({});
  const [windowChoices, setWindowChoices] = useState<Record<string, number>>({});
  const [confirmFinish, setConfirmFinish] = useState(false);
  const connected = connection === 'online';
  const blocked = !connected ? '控制内核未连接' : busy ? '正在处理游戏库操作' : undefined;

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
    else setFailure((previous) => previous ?? String(windowResult.reason));
    if (sessionResult.status === 'fulfilled') setSessions(normalizeSessions(sessionResult.value));
    else setFailure((previous) => previous ?? String(sessionResult.reason));
    setLoading(false);
  };

  useEffect(() => {
    void refresh();
    // The library intentionally refreshes when the trusted connection becomes usable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  useEffect(() => {
    setConfirmFinish(false);
  }, [session]);

  const act = async (id: string, fallback: string, action: () => Promise<void>) => {
    setBusy(id);
    setFailure(null);
    try {
      await action();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : fallback);
    } finally {
      setBusy(null);
    }
  };

  const attach = (window: WindowCandidate) => act(`attach-${window.hwnd}`, '附加失败', async () => {
    await client.rpc('attach_window', {
      hwnd: window.hwnd,
      extension_id: window.extension_id,
      profile_id: window.profile_id,
    }, { timeoutMs: 60_000 });
    notify(`已附加 ${window.title}`, 'success');
    onOpenChat();
  });

  const selectProfile = (extensionId: string, profileId: string, attached: boolean) => {
    if (!attached) {
      setProfileChoices((choices) => ({ ...choices, [extensionId]: profileId }));
      return;
    }
    void act('select', '切换预设失败', async () => {
      await client.rpc('select_preset', { extension_id: extensionId, profile_id: profileId }, { timeoutMs: 60_000 });
      setProfileChoices((choices) => ({ ...choices, [extensionId]: profileId }));
      notify('已切换会话预设', 'success');
      await refresh();
    });
  };

  const importExtension = () => act('import', '导入失败', async () => {
    await client.rpc('import_extension', { path: importPath.trim() }, { timeoutMs: 30_000 });
    setImportPath('');
    setImportOpen(false);
    notify('扩展已导入', 'success');
    await refresh();
  });

  const launch = (extension: Extension, profile: Profile, path: string) => act(`launch-${extension.extension_id}`, '启动失败', async () => {
    await client.rpc('launch_game', {
      extension_id: extension.extension_id,
      profile_id: profile.profile_id,
      ...(path ? { path } : {}),
    }, { timeoutMs: 60_000 });
    notify('已启动游戏。窗口打开后可重新扫描。', 'success');
    await refresh();
  });

  const finish = () => act('finish', '结束会话失败', async () => {
    await client.rpc('finish_session', {}, { timeoutMs: 300_000 });
    setConfirmFinish(false);
    notify('会话已结束', 'success');
    await refresh();
  });

  const activeExtension = session && target ? statePreset?.extension_id ?? target.extension_id : undefined;
  const activeProfile = statePreset?.profile_id ?? target?.profile_id;
  const sessionActions = (
    <div className="btn-row">
      <button type="button" className="btn primary" onClick={onOpenChat}>进入任务</button>
      {confirmFinish ? (
        <>
          <button type="button" className="btn danger" title={blocked} disabled={Boolean(blocked)} onClick={() => void finish()}>
            {busy === 'finish' ? '收尾中…' : '确认结束'}
          </button>
          <button type="button" className="btn" disabled={busy === 'finish'} onClick={() => setConfirmFinish(false)}>取消</button>
        </>
      ) : (
        <button type="button" className="btn" title={blocked} disabled={Boolean(blocked)} onClick={() => setConfirmFinish(true)}>结束会话</button>
      )}
    </div>
  );

  return (
    <section className="pane library-page" aria-label="游戏库">
      <header className="pane-titlebar">
        <h2>游戏库</h2>
        <div className="btn-row">
          <button type="button" className="btn-xs" title={blocked} disabled={Boolean(blocked) || loading} onClick={() => void refresh()}>
            <Icon name="refresh" size={12} className={loading ? 'spin' : undefined} /> 扫描窗口
          </button>
          <button type="button" className="btn-xs" aria-expanded={importOpen} aria-controls="extension-import" onClick={() => setImportOpen(!importOpen)}>
            <Icon name="upload" size={12} /> 导入扩展 JSON
          </button>
        </div>
      </header>
      <div className="pane-body stack">
        {importOpen ? (
          <form id="extension-import" className="library-import field-row" onSubmit={(event) => {
            event.preventDefault();
            if (importPath.trim() && !blocked) void importExtension();
          }}>
            <label className="field">
              JSON 文件绝对路径
              <input autoFocus value={importPath} onChange={(event) => setImportPath(event.target.value)} spellCheck={false} />
            </label>
            <button type="submit" className="btn primary" title={blocked} disabled={Boolean(blocked) || !importPath.trim()}>
              {busy === 'import' ? '导入中…' : '导入'}
            </button>
          </form>
        ) : null}
        {failure ? <div className="notice error" role="alert">{failure}</div> : null}
        {errors.length ? <div className="notice error" role="alert">{errors.map((item) => `${item.file} · ${item.error}`).join('；')}</div> : null}

        <div className="game-grid" aria-label="已安装扩展">
          {session && target && !extensions.some((item) => item.extension_id === activeExtension) ? (
            <article className="game-card box">
              <div className="game-card-head">
                <h3>{target.title}</h3>
                <span className="pill-tag green">控制中</span>
                <span className="mono muted">{windowId(target)}</span>
              </div>
              <div className="box-pad game-card-actions">{sessionActions}</div>
            </article>
          ) : null}
          {extensions.map((extension) => {
            const id = extension.extension_id;
            const attached = activeExtension === id;
            const gameWindows = windows.filter((window) => window.extension_id === id);
            const preferred = attached ? activeProfile : profileChoices[id] ?? (statePreset?.extension_id === id ? statePreset.profile_id : gameWindows[0]?.profile_id);
            const profile = extension.profiles.find((item) => item.profile_id === preferred) ?? extension.profiles[0];
            const candidates = gameWindows.filter((window) => window.profile_id === profile?.profile_id);
            const candidateKey = `${id}/${profile?.profile_id ?? ''}`;
            const candidate = candidates.find((window) => window.hwnd === windowChoices[candidateKey]) ?? candidates[0];
            const launchPath = launchPaths[candidateKey] ?? '';
            const shortcut = Boolean(profile?.steam_app_id || profile?.playnite_id);
            const profileInfo = [profile?.controls, profile?.scenario].filter(Boolean).join(' · ');
            const detected = gameWindows.length > 0;
            return (
              <article className="game-card box" key={id}>
                <div className="game-card-head">
                  <h3>{extension.label}</h3>
                  <span className={`pill-tag ${attached ? 'green' : detected ? 'blue' : 'grey'}`}>
                    {attached ? '控制中' : detected ? '已检测到窗口' : '未运行'}
                  </span>
                  <span className="mono muted">{id} · v{extension.version}</span>
                </div>
                <div className="box-pad game-card-actions">
                  {profile && extension.profiles.length > 1 ? (
                    <label className="field" title={profileInfo}>
                      预设
                      <select value={profile.profile_id} disabled={Boolean(blocked)} onChange={(event) => selectProfile(id, event.target.value, attached)}>
                        {extension.profiles.map((item) => {
                          const matches = item.profile_id === activeProfile || gameWindows.some((window) =>
                            window.profile_id === item.profile_id && window.hwnd === target?.hwnd && window.pid === target?.pid && window.started === target?.started);
                          return <option key={item.profile_id} value={item.profile_id} disabled={attached && !matches}>{item.label}</option>;
                        })}
                      </select>
                    </label>
                  ) : profile ? <span className="game-profile" title={profileInfo}><Icon name="settings" size={13} /> {profile.label}</span> : null}
                  {profileInfo ? <p className="game-profile-note" title={profileInfo}>{profileInfo}</p> : null}
                  {attached && target ? <span className="game-window-id mono" title={target.title}>{windowId(target)}</span> : null}
                  {!attached && candidate && candidates.length > 1 ? (
                    <label className="field">
                      匹配窗口
                      <select value={candidate.hwnd} onChange={(event) => setWindowChoices((choices) => ({ ...choices, [candidateKey]: Number(event.target.value) }))}>
                        {candidates.map((window) => <option key={window.hwnd} value={window.hwnd}>{window.title} · {windowId(window)}</option>)}
                      </select>
                    </label>
                  ) : null}
                  {!attached && candidate ? <span className="game-window-id mono" title={candidate.title}>{windowId(candidate)}</span> : null}
                  {!attached && !candidate && profile && !shortcut ? (
                    <label className="field">
                      可执行文件路径
                      <input
                        value={launchPath}
                        onChange={(event) => setLaunchPaths((paths) => ({ ...paths, [candidateKey]: event.target.value }))}
                        placeholder={profile.executable}
                        spellCheck={false}
                      />
                    </label>
                  ) : null}
                  <div className="game-primary">
                    {attached ? sessionActions : candidate ? (
                      <button type="button" className="btn primary" title={blocked} disabled={Boolean(blocked)} onClick={() => void attach(candidate)}>
                        <Icon name="monitor" size={14} /> {busy === `attach-${candidate.hwnd}` ? '附加中…' : '附加窗口'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn primary"
                        title={blocked ?? (!profile ? '此扩展没有可用预设' : !shortcut && !launchPath.trim() ? '请输入可执行文件绝对路径' : undefined)}
                        disabled={Boolean(blocked) || !profile || (!shortcut && !launchPath.trim())}
                        onClick={() => { if (profile) void launch(extension, profile, shortcut ? '' : launchPath.trim()); }}
                      >
                        <Icon name="play" size={14} /> {busy === `launch-${id}` ? '启动中…' : '启动游戏'}
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
        {!extensions.length && !(session && target) ? (
          <p className="empty-hint">{loading ? '正在读取游戏库…' : '没有可用扩展'}</p>
        ) : null}

        <section className="library-history" aria-labelledby="library-history-title">
          <div className="box-head">
            <h3 id="library-history-title">历史会话</h3>
            <span className="pill-tag grey">{sessions.length} 条</span>
          </div>
          {sessions.length ? sessions.map((item) => (
            <div className="session-row" key={item.id}>
              <div>
                <strong>{item.title}</strong>
                <small className="mono">{[formatDate(item.createdAt), item.extension_id, item.id.slice(0, 8)].filter(Boolean).join(' · ')}</small>
              </div>
              <button type="button" className="btn-xs" title={!connected ? '控制内核未连接' : undefined} onClick={() => onReplay(item.id)} disabled={!connected}>
                <Icon name="play" size={12} /> 回放
              </button>
            </div>
          )) : <p className="empty-hint">暂无历史会话</p>}
        </section>
      </div>
    </section>
  );
}
