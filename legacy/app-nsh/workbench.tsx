import { Image, Scroll, signal, Text, Video, View } from 'nsh';
import type { JSX } from 'nsh';
import { Button, Input, ResizablePanel, ResizablePanelGroup, Slider } from 'nsh/base';
import { Service } from 'lumine-play-studio-native';

type Profile = { profile_id: string; label: string; controls: string; pi_prompt: string };
type Extension = { extension_id: string; version: string; label: string; profiles: Profile[] };
type GameWindow = { hwnd: number; pid: number; title: string };
type EventRow = { type: string; elapsed?: number; request_id?: string; submission_session_id?: string; reason?: string; instruction?: string; phase?: string; frame_url?: string | null };
type Episode = { id: string; manifest: { target: GameWindow } };
type Replay = { video: string | null; poster: string | null; start: number; duration: number; events: EventRow[]; decisions: EventRow[] };
type Replies = {
  library: { extensions: Extension[]; errors: { file: string; error: string }[] };
  windows: GameWindow[];
  attach: { session_id: string; target: GameWindow };
  open: { provider?: string; model?: string; image: boolean };
  prompt: { text: string };
  preview: { url: string; elapsed: number } | null;
  health: { status: string; engine: string };
  history: Episode[];
  replay: Replay;
};
type Command = keyof Replies | 'import' | 'launch' | 'stop' | 'cancel' | 'finish' | 'grant' | 'execute' | 'observe'
  | 'model_verify' | 'model_repair' | 'model_install' | 'model_start' | 'model_stop' | 'model_status' | 'model_test';
type Wire = { type: 'result'; id: string; result?: unknown; error?: string }
  | { type: 'delta'; text: string }
  | { type: 'tool'; id: string; op: 'execute' | 'observe' | 'stop'; session_id: string; instruction?: string; reason?: string }
  | { type: 'handoff'; granted: boolean; reason: string; elapsed: number }
  | { type: 'error'; error: string };

const executor = new Service();
const planner = new Service();
const pending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
let serial = 0;
const pane = signal('聊天');
const status = signal('准备启动');
const draft = signal('');
const provider = signal('');
const model = signal('');
const endpoint = signal('http://127.0.0.1:8000');
const importPath = signal('');
const launchPath = signal('');
const modelDirectory = signal('');
const checksumManifest = signal('');
const modelResult = signal('');
const caption = signal('等待附加游戏窗口');
const activeId = signal('');
const image = signal('');
const assistant = signal(false);
const granted = signal(false);
const busy = signal(false);
const folded = signal(false);
const library = signal<Extension[]>([]);
const episodes = signal<Episode[]>([]);
const timeline = signal<EventRow[]>([]);
const selection = signal<EventRow | null>(null);
const current = signal<{ extension: Extension; profile: Profile } | null>(null);
const replay = signal<Replay | null>(null);
const frame = signal(0);
const replayPaused = signal(false);
const mediaDuration = signal(0);
const duration = signal(0);
const messages = signal<{ who: string; text: string }[]>([]);
const streaming = signal('');
const sidebarWidth = signal(340);
const timelineHeight = signal(235);
let video: { seek(seconds: number): void } | undefined;
let previewPending = false;

function rpc<K extends Command>(service: Service, op: K, fields = {}): Promise<K extends keyof Replies ? Replies[K] : unknown> {
  const id = String(++serial);
  const deferred = Promise.withResolvers<unknown>();
  const timeout = setTimeout(() => { pending.delete(id); deferred.reject(new Error('服务请求超时')); }, 200_000);
  pending.set(id, deferred);
  if (!service.send(JSON.stringify({ ...fields, op, id }))) {
    pending.delete(id);
    deferred.reject(new Error('服务已断开'));
  }
  // Both peers are shipped with the app. Reply types follow the command associated with this request ID.
  return deferred.promise.finally(() => clearTimeout(timeout)) as Promise<K extends keyof Replies ? Replies[K] : unknown>;
}

function task(work: () => Promise<unknown>) {
  void work().catch((error) => status.set(String(error.message ?? error)));
}

function drain(service: Service) {
  for (let index = 0; index < 24; index++) {
    const line = service.receive();
    if (!line) break;
    try {
      const item: Wire = JSON.parse(line);
      if (!item || typeof item.type !== 'string') throw new Error('本地服务返回无效消息');
      if (item.type === 'result') {
        const entry = pending.get(item.id);
        pending.delete(item.id);
        if (item.error) entry?.reject(new Error(item.error)); else entry?.resolve(item.result);
        const decision = item.result as Partial<EventRow> | undefined;
        if (service === executor && decision?.request_id && decision.submission_session_id === activeId()) {
          timeline.update((events) => [...events, { ...decision, type: 'decision' }]);
        }
      } else if (item.type === 'delta') streaming.update((text) => text + item.text);
      else if (item.type === 'tool') {
        const { type: _, id, op, ...fields } = item;
        rpc(executor, op, fields).then(
          (result) => planner.send(JSON.stringify({ op: 'tool_response', tool_id: id, result })),
          (error) => planner.send(JSON.stringify({ op: 'tool_response', tool_id: id, error: error.message })),
        );
      } else if (item.type === 'handoff') {
        granted.set(item.granted);
        timeline.update((events) => [...events, item]);
        status.set(item.reason);
        if (item.granted) {
          if (!busy() && messages().some((message) => message.who === '你')) {
            task(() => prompt('玩家已交还操作权。请先查看新画面，再按对话中的最新要求继续。'));
          }
        } else if (assistant() && busy() && item.reason.startsWith('玩家按')) {
          task(() => rpc(planner, 'cancel'));
        }
      } else if (item.type === 'error') status.set(item.error);
    } catch (error) { status.set(String(error)); }
  }
}

async function refreshLibrary() {
  const result = await rpc(executor, 'library');
  library.set(result.extensions);
  if (result.errors.length) status.set(result.errors.map((item) => `${item.file} ${item.error}`).join(' · '));
}

async function connect() {
  const result = await rpc(planner, 'open', { provider: provider(), model: model(), session_id: activeId(), pi_prompt: current()?.profile.pi_prompt });
  assistant.set(true);
  status.set(`${result.provider ?? '未配置'} / ${result.model ?? '无模型'}${result.image ? '' : ' · 当前模型仅文本'}`);
}

async function attach(extension: Extension, profile: Profile, hwnd: number) {
  await rpc(executor, 'stop');
  if (assistant()) await rpc(planner, 'cancel');
  assistant.set(false);
  const attached = await rpc(executor, 'attach', { extension_id: extension.extension_id, profile_id: profile.profile_id, hwnd });
  current.set({ extension, profile });
  activeId.set(attached.session_id);
  caption.set(attached.target.title);
  replay.set(null);
  timeline.set([]);
  selection.set(null);
  messages.set([]);
  duration.set(0);
  frame.set(0);
  image.set('');
  pane.set('聊天');
  await connect();
}

function submit() {
  const text = draft().trim();
  if (!text || busy()) return;
  draft.set('');
  messages.update((rows) => [...rows, { who: '你', text }]);
  task(() => prompt(text));
}

async function prompt(text: string) {
  busy.set(true);
  streaming.set('');
  try {
    if (!assistant()) await connect();
    const response = await rpc(planner, 'prompt', { text });
    const answer = response.text || streaming();
    if (answer) messages.update((rows) => [...rows, { who: 'Pi', text: answer }]);
  } finally { busy.set(false); streaming.set(''); }
}

async function stop() {
  await rpc(executor, 'stop');
  if (assistant()) await rpc(planner, 'cancel');
}

function selectEvent(event: EventRow) {
  selection.set(event);
  seek(event.elapsed ?? 0);
}

function seek(seconds: number) {
  frame.set(seconds);
  const playback = replay();
  if (playback?.video) {
    replayPaused.set(true);
    video?.seek(Math.min(mediaDuration(), Math.max(0, seconds - playback.start)));
  }
}

export function startServices() {
  for (const [service, name] of [[executor, 'session'], [planner, 'planner']] as const) {
    const failure = service.start(name);
    if (failure) status.set(`${name} 启动失败 · ${failure}`);
  }
  setInterval(() => { drain(executor); drain(planner); }, 32);
  setInterval(() => {
    if (!activeId() || replay() || previewPending) return;
    previewPending = true;
    const sessionId = activeId();
    rpc(executor, 'preview', { session_id: sessionId }).then((picture) => {
      if (activeId() === sessionId && picture) { image.set(picture.url); duration.set(picture.elapsed); }
    }).catch(() => undefined).finally(() => { previewPending = false; });
  }, 220);
  task(async () => { await refreshLibrary(); status.set('选择游戏并附加窗口'); });
}

function Action(props: { label: string; action: () => void; primary?: boolean; disabled?: boolean }) {
  return <Button accessibilityLabel={props.label} disabled={props.disabled} onPress={props.action}
    class={props.primary ? 'rounded-md bg-primary px-3 py-2 hover:opacity-85 focus-visible:outline-2' : 'rounded-md border border-border bg-card px-3 py-2 hover:bg-muted focus-visible:outline-2'}>
    <Text class={props.primary ? 'text-sm text-primary-foreground' : 'text-sm text-foreground'}>{props.label}</Text>
  </Button>;
}

function Field(props: { label: string; value: string; edit: (value: string) => void }) {
  return <View class="gap-1"><Text class="text-xs text-muted-foreground">{props.label}</Text><Input accessibilityLabel={props.label} value={props.value} onChange={({ value }) => props.edit(value)} class="rounded-md border border-border bg-card px-2 py-2 text-sm" /></View>;
}

function Chat() {
  return <View class="flex-1 gap-2 p-4">
    <Text class="text-base font-semibold">Pi 助手</Text>
    <Text class="text-xs text-muted-foreground">{current()?.extension.label ?? '共玩会话'}</Text>
    <Scroll class="flex-1"><View class="gap-3 py-3">
      <Each of={messages()}>{(entry) => <View class="gap-1 rounded-md border border-border bg-card p-3"><Text class="text-xs font-semibold text-primary">{entry().who}</Text><Text class="text-sm">{entry().text}</Text></View>}</Each>
      <If when={streaming()}><Text class="p-2 text-sm">{streaming()}</Text></If>
    </View></Scroll>
    <Input accessibilityLabel="给 Pi 发消息" placeholder="观察画面，或告诉 Pi 下一步…" multiline submitBehavior="submit" value={draft()} onChange={({ value }) => draft.set(value)} onSubmit={submit} class="h-20 rounded-lg border border-border bg-card p-3 text-sm" />
    <View class="flex-row justify-end gap-2"><Action label="取消" action={() => task(stop)} disabled={!busy()} /><Action label="发送" primary action={submit} disabled={busy() || !draft().trim()} /></View>
  </View>;
}

function Games() {
  const matches = signal<Record<string, GameWindow[]>>({});
  return <Scroll class="flex-1"><View class="gap-3 p-4">
    <Text class="text-base font-semibold">游戏库</Text>
    <Each of={library()}>{(item) => <View class="gap-2 rounded-lg border border-border bg-card p-3">
      <Text class="font-semibold">{item().label}</Text>
      <Text class="text-xs text-muted-foreground">{item().version}</Text>
      <Each of={item().profiles}>{(profile) => {
        const key = () => `${item().extension_id}/${profile().profile_id}`;
        const ids = () => ({ extension_id: item().extension_id, profile_id: profile().profile_id });
        return <View class="gap-2"><Text class="text-sm">{profile().label}</Text><Text class="text-xs text-muted-foreground">{profile().controls}</Text>
          <View class="flex-row gap-2">
            <Action label="查找窗口" action={() => task(async () => {
              const found = await rpc(executor, 'windows', ids());
              matches.update((rows) => ({ ...rows, [key()]: found }));
              status.set(found.length ? '选择目标窗口' : '未找到已打开的游戏窗口');
            })} />
            <Action label="启动" action={() => task(async () => { await rpc(executor, 'launch', { ...ids(), path: launchPath() }); status.set('已请求启动，打开后查找窗口'); })} />
          </View>
          <Each of={matches()[key()] ?? []}>{(match) => <Action label={`附加 ${match().title} · ${match().pid}`} action={() => task(() => attach(item(), profile(), match().hwnd))} />}</Each>
        </View>;
      }}</Each>
    </View>}</Each>
    <Field label="游戏可执行文件路径" value={launchPath()} edit={launchPath.set} />
    <Field label="扩展清单路径" value={importPath()} edit={importPath.set} />
    <Action label="导入扩展" disabled={!importPath().trim()} action={() => task(async () => { await rpc(executor, 'import', { path: importPath().trim() }); await refreshLibrary(); status.set('已导入扩展'); })} />
  </View></Scroll>;
}

function Settings() {
  return <Scroll class="flex-1"><View class="gap-3 p-4">
    <Text class="text-base font-semibold">设置</Text>
    <View class="gap-3 rounded-lg border border-border bg-card p-3">
      <Text class="font-semibold">Lumine 2 · WSL2</Text>
      <Field label="本地服务地址" value={endpoint()} edit={endpoint.set} />
      <Action label="检查健康" action={() => task(async () => {
        const result = await rpc(executor, 'health', { endpoint: endpoint().trim() });
        status.set(`模型服务 ${result.status} · ${result.engine}`);
      })} />
      <Field label="权重目录" value={modelDirectory()} edit={modelDirectory.set} />
      <Field label="SHA-256 清单路径" value={checksumManifest()} edit={checksumManifest.set} />
      <View class="flex-row flex-wrap gap-2">
        <Each of={[
          { label: '安装', operation: 'model_install' }, { label: '启动', operation: 'model_start' }, { label: '停止', operation: 'model_stop' },
          { label: '查看运行状态', operation: 'model_status' },
          { label: '校验分片', operation: 'model_verify' }, { label: '修复分片', operation: 'model_repair' }, { label: '测试首帧', operation: 'model_test' },
        ] as const}>{(entry) => <Action label={entry().label} action={() => task(async () => {
          modelResult.set(`${entry().label}中…`);
          try { modelResult.set(JSON.stringify(await rpc(executor, entry().operation, { model_dir: modelDirectory(), manifest: checksumManifest() }), null, 2)); }
          catch (error) { modelResult.set(String(error)); }
        })} />}</Each>
      </View>
      <If when={modelResult()}><Text class="text-xs">{modelResult()}</Text></If>
    </View>
    <View class="gap-3 rounded-lg border border-border bg-card p-3">
      <Text class="font-semibold">Pi 规划模型</Text>
      <Field label="Provider" value={provider()} edit={provider.set} />
      <Field label="模型" value={model()} edit={model.set} />
      <Action label="连接模型" disabled={busy()} action={() => task(connect)} />
    </View>
    <Action label="读取本地录像" action={() => task(async () => { episodes.set(await rpc(executor, 'history')); })} />
    <Each of={episodes()}>{(episode) => <Action label={`回放 ${episode().manifest.target.title}`} action={() => task(async () => {
      await stop();
      const playback = await rpc(executor, 'replay', { session_id: episode().id });
      selection.set(null);
      replayPaused.set(false);
      mediaDuration.set(0);
      frame.set(playback.start);
      replay.set(playback);
    })} />}</Each>
  </View></Scroll>;
}

function Workspace() {
  const events = () => {
    const playback = replay();
    return playback ? [...playback.events, ...playback.decisions.filter((item) => item.phase === 'response').map((item) => ({ ...item, type: 'decision' }))].sort((a, b) => (a.elapsed ?? 0) - (b.elapsed ?? 0)) : timeline();
  };
  const maxTime = () => {
    const playback = replay();
    return Math.max(1, playback ? Math.max(playback.duration, playback.start + mediaDuration()) : duration());
  };
  return <View class="flex-1 gap-2 p-3">
    <View class="flex-row items-center justify-between gap-2 rounded-lg border border-border bg-card p-2">
      <Text class="font-semibold">{caption()}</Text>
      <View class="flex-row gap-2">
        <If when={replay()?.video}><Action label={replayPaused() ? '播放' : '暂停'} action={() => replayPaused.update((paused) => !paused)} /></If>
        <Action label="回到实时" disabled={!replay()} action={() => { replay.set(null); selection.set(null); }} />
        <Action label={granted() ? '立即接管' : '交给助手'} disabled={!activeId() || !!replay()} action={() => task(async () => {
          if (granted()) await stop();
          else { await rpc(executor, 'grant'); status.set('请在 10 秒内切回游戏；Ctrl+F12 可接管'); }
        })} />
        <Action label="结束会话" disabled={!activeId()} action={() => task(async () => { await stop(); await rpc(executor, 'finish'); activeId.set(''); image.set(''); status.set('会话已结束'); })} />
      </View>
    </View>
    <ResizablePanelGroup axis="vertical" class="flex-1" handleAccessibilityLabel="调整决策时间轴">
      <ResizablePanel minSize={180} class="rounded-lg bg-zinc-900">
        <If when={replay()?.video} else={<If when={image()} else={<View class="flex-1 items-center justify-center"><Text class="text-zinc-400">{replay() ? '该会话没有已编码的录像' : '游戏画面等待连接'}</Text></View>}><Image src={image()} class="flex-1 object-contain" /></If>}>
          <Video src={replay()?.video ?? ''} poster={replay()?.poster ?? undefined} paused={replayPaused()} onLoad={({ duration }) => { mediaDuration.set(duration); status.set('录像已加载'); }} onProgress={({ currentTime }) => { if (!replayPaused()) frame.set((replay()?.start ?? 0) + currentTime); }} onEnd={() => replayPaused.set(true)} onError={({ message }) => status.set(`录像播放失败 · ${message}`)} ref={(player) => { video = player; }} class="flex-1 object-contain" />
        </If>
      </ResizablePanel>
      <ResizablePanel size={folded() ? 45 : timelineHeight()} minSize={folded() ? 45 : 180} maxSize={folded() ? 45 : 430} fixed onResize={({ size }) => { if (!folded()) timelineHeight.set(size); }} class="gap-2 rounded-lg border border-border bg-card p-2">
        <View class="flex-row items-center justify-between"><Text class="font-semibold">{replay() ? '历史回放 · 决策时间轴' : '决策时间轴'}</Text><Action label={folded() ? '展开' : '收起'} action={() => folded.update((value) => !value)} /></View>
        <If when={!folded()}>
          <Slider accessibilityLabel="回放时间" min={0} max={maxTime()} step={0.1} value={frame()} onChange={({ value }) => { if (typeof value === 'number') seek(value); }} />
          <Scroll class="flex-1"><View class="gap-1">
            <Each of={events()}>{(event) => <Action label={`${Number(event().elapsed ?? 0).toFixed(1)}s · ${event().reason ?? event().instruction ?? event().type}`} action={() => selectEvent(event())} />}</Each>
            <If when={selection()}><View class="gap-2"><If when={selection()?.frame_url}><Image src={selection()?.frame_url ?? ''} class="h-32 object-contain" /></If><Text class="text-sm">{JSON.stringify(selection(), null, 2)}</Text></View></If>
          </View></Scroll>
        </If>
      </ResizablePanel>
    </ResizablePanelGroup>
    <Text class="text-xs text-muted-foreground">{status()}</Text>
  </View>;
}

export function Workbench(): JSX.Element {
  return <View class="flex-1 bg-background text-foreground">
    <View class="h-14 flex-row items-center gap-3 border-b border-border bg-card px-4"><Text class="rounded-md bg-primary px-2 py-1 text-primary-foreground">✦</Text><Text class="text-lg font-semibold">Lumine Play Studio</Text><Text class="text-xs text-muted-foreground">Windows 工作台 · Ctrl+F12 接管</Text></View>
    <View class="flex-1 flex-row">
      <View class="gap-2 border-r border-border bg-muted p-2"><Each of={['聊天', '游戏库', '设置']}>{(label) => <Action label={label()} primary={pane() === label()} action={() => pane.set(label())} />}</Each></View>
      <ResizablePanelGroup class="flex-1" handleAccessibilityLabel="调整侧栏">
        <ResizablePanel size={sidebarWidth()} fixed minSize={280} maxSize={520} onResize={({ size }) => sidebarWidth.set(size)} class="border-r border-border bg-card">
          {() => pane() === '游戏库' ? <Games /> : pane() === '设置' ? <Settings /> : <Chat />}
        </ResizablePanel>
        <ResizablePanel minSize={440}><Workspace /></ResizablePanel>
      </ResizablePanelGroup>
    </View>
  </View>;
}
