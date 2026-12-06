import { useCallback, useEffect, useMemo, useState } from 'react';
import { useConnection, useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';
import type { StudioLogEntry, StudioLogLevel, StudioLogSource, StudioLogsResponse } from '../lib/types';

const SOURCE_LABELS: Record<StudioLogSource, string> = {
  control: '控制内核',
  model: '执行模型',
  tunnel: 'SSH 隧道',
  planner: 'Pi 规划',
  session: '游戏会话',
  obs: 'OBS 采集',
  rpc: 'RPC',
};

const LEVEL_LABELS: Record<StudioLogLevel, string> = {
  info: '信息',
  warn: '警告',
  error: '错误',
};

function formatClock(iso: string): string {
  if (!iso) return '--:--:--';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso.slice(11, 19) || iso;
  return parsed.toLocaleTimeString('zh-CN', { hour12: false });
}

function prettyJson(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function LogsPane({ onClose }: { onClose: () => void }) {
  const client = useControlClient();
  const notify = useNotify();
  const connection = useConnection();
  const modelRuntime = useStudioState((state) => state.model_runtime);
  const tunnelRuntime = useStudioState((state) => state.tunnel_runtime);

  const [logPath, setLogPath] = useState('');
  const [total, setTotal] = useState(0);
  const [entries, setEntries] = useState<StudioLogEntry[]>([]);
  const [level, setLevel] = useState<'all' | StudioLogLevel>('all');
  const [source, setSource] = useState<'all' | StudioLogSource>('all');
  const [search, setSearch] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);

  const connected = connection === 'online';

  const fetchLogs = useCallback(async (silent = false) => {
    if (!connected) return;
    if (!silent) setLoading(true);
    try {
      const args: Record<string, unknown> = { limit: 200 };
      if (level !== 'all') args.level = level;
      if (source !== 'all') args.source = source;
      if (search.trim()) args.search = search.trim();
      const response = await client.rpc<StudioLogsResponse>('get_logs', args, { timeoutMs: 10_000 });
      setLogPath(response?.path ?? '');
      setTotal(typeof response?.total === 'number' ? response.total : 0);
      const next = Array.isArray(response?.entries) ? response.entries : [];
      setEntries((previous) => (
        previous.length === next.length && previous.every((entry, index) => entry.id === next[index]?.id)
          ? previous
          : next
      ));
    } catch (error) {
      if (!silent) notify(error instanceof Error ? error.message : '读取日志失败', 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [connected, client, level, source, search, notify]);

  useEffect(() => {
    if (!connected) return;
    void fetchLogs(false);
  }, [connected, fetchLogs]);

  useEffect(() => {
    if (!connected || !autoRefresh) return;
    const timer = window.setInterval(() => {
      void fetchLogs(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [connected, autoRefresh, fetchLogs]);

  const orderedEntries = useMemo(() => [...entries].reverse(), [entries]);

  const copyText = async (content: string, okMessage: string) => {
    try {
      await navigator.clipboard.writeText(content);
      notify(okMessage, 'success');
    } catch {
      notify('复制失败，请手动选中复制。', 'error');
    }
  };

  const copyAllLogs = async () => {
    if (!entries.length) {
      notify('当前没有可复制的日志。', 'neutral');
      return;
    }
    const text = entries
      .map((item) => {
        const head = `[${item.ts}] [${item.level.toUpperCase()}] [${item.source}] ${item.message}`;
        return item.detail !== undefined ? `${head}\n${prettyJson(item.detail)}` : head;
      })
      .join('\n');
    await copyText(text, `已复制 ${entries.length} 条日志。`);
  };

  const clearLogs = async () => {
    if (!connected) return;
    setLoading(true);
    try {
      await client.rpc('clear_logs', {}, { timeoutMs: 10_000 });
      notify('已清空工作台日志文件。', 'success');
      await fetchLogs(true);
    } catch (error) {
      notify(error instanceof Error ? error.message : '清空日志失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <section id="pane-logs" className="pane logs-drawer panel-card" aria-labelledby="logs-title" onKeyDown={(event) => {
      if (event.key === 'Escape') onClose();
    }}>
      <div className="pane-head">
        <h2 id="logs-title">运行日志</h2>
        <div className="btn-row">
          <span className="pill-tag grey">{total} 条</span>
          <button type="button" className="btn-xs" onClick={onClose}>关闭日志</button>
        </div>
      </div>

      <div className="pane-body stack">
        {/* 日志文件路径栏与操作 */}
        <article className="box">
          <div className="box-pad">
            <div className="log-path-bar">
              <div className="log-path-meta">
                <Icon name="file" size={13} />
                <span className="mono log-path-text" title={logPath || '等待连接控制内核'}>
                  {logPath || '未连接控制内核'}
                </span>
              </div>
              {logPath ? (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => void copyText(logPath, '已复制日志文件路径。')}
                  title="复制日志文件完整路径"
                >
                  复制路径
                </button>
              ) : null}
            </div>

            <div className="log-filters">
              <div className="seg-group" role="group" aria-label="日志级别过滤">
                {(['all', 'info', 'warn', 'error'] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={level === item}
                    onClick={() => setLevel(item)}
                  >
                    {item === 'all' ? '全部' : LEVEL_LABELS[item]}
                  </button>
                ))}
              </div>
              <select
                aria-label="按模块过滤"
                value={source}
                onChange={(event) => setSource(event.target.value as 'all' | StudioLogSource)}
              >
                <option value="all">全部模块</option>
                {(Object.keys(SOURCE_LABELS) as StudioLogSource[]).map((key) => (
                  <option key={key} value={key}>{SOURCE_LABELS[key]}</option>
                ))}
              </select>
            </div>

            <div className="log-search-row">
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="筛选关键词…"
                aria-label="筛选日志关键词"
              />
              <button
                type="button"
                className={`btn btn-xs ${autoRefresh ? 'btn-primary' : ''}`}
                aria-pressed={autoRefresh}
                onClick={() => setAutoRefresh((prev) => !prev)}
                title="每 2.5 秒自动同步最新日志"
              >
                {autoRefresh ? '实时跟踪中' : '已暂停跟踪'}
              </button>
            </div>

            <div className="btn-row">
              <button type="button" className="btn btn-xs" disabled={!connected || loading} onClick={() => void fetchLogs(false)}>
                <Icon name="refresh" size={12} className={loading ? 'spin' : undefined} /> 刷新
              </button>
              <button type="button" className="btn btn-xs" disabled={!entries.length} onClick={() => void copyAllLogs()}>
                <Icon name="file" size={12} /> 复制当前列表
              </button>
              <button type="button" className="btn btn-xs" disabled={!connected || loading} onClick={() => void clearLogs()}>
                <Icon name="trash" size={12} /> 清空日志文件
              </button>
            </div>
          </div>
        </article>

        {/* 结构化日志流 */}
        <article className="box">
          <div className="box-pad">
            <div className="box-head">
              <h3 title="最新在上">事件记录</h3>
            </div>

            {orderedEntries.length === 0 ? (
              <div className="empty-hint" style={{ padding: '18px 8px' }}>
                {connected ? '没有匹配的日志' : '控制内核离线'}
              </div>
            ) : (
              <div className="log-list" role="log" aria-live="polite">
                {orderedEntries.map((item) => {
                  const tone = item.level === 'error' ? 'red' : item.level === 'warn' ? 'amber' : 'blue';
                  return (
                    <div key={item.id} className={`log-row level-${item.level}`}>
                      <div className="log-row-head">
                        <span className="mono log-time">{formatClock(item.ts)}</span>
                        <span className={`pill-tag ${tone}`}>{LEVEL_LABELS[item.level] ?? item.level}</span>
                        <span className="pill-tag grey">{SOURCE_LABELS[item.source] ?? item.source}</span>
                        <span className="log-msg">{item.message}</span>
                      </div>
                      {item.detail !== undefined ? (
                        <details className="log-detail">
                          <summary>查看结构化详情</summary>
                          <pre>{prettyJson(item.detail)}</pre>
                        </details>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </article>

        {/* 托管子进程原始输出尾部（按需展开） */}
        {tunnelRuntime.log_tail && tunnelRuntime.log_tail.length > 0 ? (
          <details className="thinking-box" open={tunnelRuntime.state === 'failed'}>
            <summary>
              <Icon name="wifi" size={13} />
              <span>SSH 隧道实时输出（{tunnelRuntime.log_tail.length} 行）</span>
              <span className="chev">▾</span>
            </summary>
            <div className="thinking-body" style={{ whiteSpace: 'normal' }}>
              <pre className="log-tail">{tunnelRuntime.log_tail.join('\n')}</pre>
            </div>
          </details>
        ) : null}

        {modelRuntime.log_tail && modelRuntime.log_tail.length > 0 ? (
          <details className="thinking-box" open={modelRuntime.state === 'failed'}>
            <summary>
              <Icon name="cpu" size={13} />
              <span>本机 WSL 模型进程输出（{modelRuntime.log_tail.length} 行）</span>
              <span className="chev">▾</span>
            </summary>
            <div className="thinking-body" style={{ whiteSpace: 'normal' }}>
              <pre className="log-tail">{modelRuntime.log_tail.join('\n')}</pre>
            </div>
          </details>
        ) : null}
      </div>
    </section>
  );
}
