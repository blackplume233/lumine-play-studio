"""Exercise an actual game window, local model health, recording, and restart replay."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]


class StudioProcess:
    def __init__(self, directory):
        self.ui_token = os.urandom(32).hex()
        environment = {**os.environ, 'LUMINE_STUDIO_DATA': str(directory),
                       'LUMINE_CONTROL_LOCK': str(directory / 'runtime.json'),
                       'LUMINE_CONTROL_PARENT': '1', 'LUMINE_UI_TOKEN': self.ui_token}
        self.process = subprocess.Popen(['node', 'services/control/main.mjs'], cwd=ROOT, env=environment,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8')

    def __enter__(self):
        self.url = json.loads(self.process.stdout.readline())['url']
        return self

    def __exit__(self, *_):
        self.process.stdin.close()
        assert self.process.wait(timeout=45) == 0

    def call(self, operation, expected_error=None, **args):
        request = Request(self.url + '/rpc', data=json.dumps({'operation': operation, 'args': args}).encode(),
                          headers={'Authorization': f'Bearer {self.ui_token}', 'Content-Type': 'application/json'})
        try:
            with urlopen(request, timeout=110) as response:
                body = json.load(response)
        except HTTPError as error:
            body = json.load(error)
        if expected_error:
            assert body.get('error', {}).get('code') == expected_error, body
            return None
        assert body.get('ok'), body
        return body['result']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence', required=True, type=Path)
    parser.add_argument('--extension', default='samsara-room')
    parser.add_argument('--profile', default='steam-pc')
    parser.add_argument('--infer', action='store_true', help='Send a real observed frame to Lumine, with input disabled')
    parser.add_argument('--takeover', action='store_true', help='Use the desktop hotkey while a real model request is in flight')
    args = parser.parse_args()
    folder = args.evidence.resolve()
    folder.mkdir(parents=True)
    identity = {'extension_id': args.extension, 'profile_id': args.profile}
    with StudioProcess(folder) as studio:
        library = studio.call('list_presets')
        assert {entry['target_id'] for entry in library['extensions']} >= {'azur-promilia', 'samsara-room'}
        assert studio.call('model_health')['status'] == 'ok'
        windows = studio.call('list_windows', **identity)
        assert len(windows) == 1, windows
        attached = studio.call('attach_window', **identity, hwnd=windows[0]['hwnd'])
        session_id = attached['session_id']
        deadline = time.monotonic() + 7
        while time.monotonic() < deadline:
            diag = studio.call('diag_snapshot')
            if diag['obs']['stream_url'] and diag['obs']['fps'] > 0:
                break
            time.sleep(.2)
        else:
            raise AssertionError(diag)
        observation = studio.call('observe_game', session_id=session_id)
        assert observation['image'] and observation['url'].startswith('/media/')
        with urlopen(diag['obs']['stream_url'], timeout=3) as stream:
            assert stream.headers.get_content_type() == 'multipart/x-mixed-replace'
            assert b'Content-Type: image/jpeg' in stream.read(512)
        studio.call('execute_subgoal', expected_error='input_not_authorized', session_id=session_id, instruction='观察房间')
        studio.call('observe_game', expected_error='stale_session', session_id='0' * 32)
        if args.infer:
            decision = studio.call('test_single_frame', session_id=session_id)
            assert decision['submitted'] and not decision.get('error'), decision
            assert len(decision['actions']) == 6 and not decision['slices'] and not decision['input_sent'], decision
        if args.takeover:
            from concurrent.futures import ThreadPoolExecutor
            from pywinauto import Desktop, keyboard
            diagnostics = studio.call('diag_snapshot')
            assert not diagnostics['integrity']['uipi_elevated'], diagnostics['integrity']
            studio.call('set_autonomy', mode='delegate')
            Desktop(backend='win32').window(handle=windows[0]['hwnd']).set_focus()
            with ThreadPoolExecutor() as executor:
                pending = executor.submit(studio.call, 'execute_subgoal', 'input_not_authorized',
                                          session_id=session_id, instruction='Observe only. Do not send input.')
                for _ in range(40):
                    if (studio.call('diag_snapshot').get('input_lease') or {}).get('owner') == 'motor':
                        break
                    time.sleep(.04)
                else:
                    raise AssertionError('未观察到在途动作推理')
                keyboard.send_keys('{VK_CONTROL down}{F12 down}')
                time.sleep(.15)
                keyboard.send_keys('{F12 up}{VK_CONTROL up}')
                pending.result(timeout=35)
            assert studio.call('diag_snapshot')['input_lease']['owner'] == 'idle'
        studio.call('finish_session')
    with StudioProcess(folder) as studio:
        history = studio.call('list_sessions')
        assert history[0]['id'] == session_id
        assert history[0]['manifest']['profile_id'] == args.profile
        replay = studio.call('session_replay', session_id=session_id)
        assert replay['video'] and any(event['type'] == 'attached' for event in replay['events'])
    video = folder / 'sessions' / session_id / replay['video_file']
    subprocess.run(['ffmpeg', '-v', 'error', '-xerror', '-i', str(video), '-f', 'null', '-'], check=True, timeout=30)
    report = {'session_id': attached['session_id'], 'title': attached['target']['title'], 'profile': identity,
              'checks': ['库中存在两个预设', '真实模型健康', '附加实机窗口', '捕获真实画面', '拒绝未授权执行与旧观察', '录像可解码', '重启可查同一录像']}
    if args.infer:
        report['checks'].append('真实游戏帧通过 Lumine 推理，无输入发送')
        report['inference_seconds'] = decision['duration']
    if args.takeover:
        report['checks'].append('真实在途推理中 Ctrl+F12 接管，迟到动作零发送')
    (folder / 'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
