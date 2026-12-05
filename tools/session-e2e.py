"""Exercise an actual game window, local model health, recording, and restart replay."""
import argparse
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time


ROOT = Path(__file__).resolve().parents[1]


class SessionProcess:
    def __init__(self, directory):
        environment = {**os.environ, 'LUMINE_STUDIO_DATA': str(directory), 'PYTHONUTF8': '1'}
        self.process = subprocess.Popen([sys.executable, str(ROOT / 'services/session/main.py')], cwd=ROOT, env=environment,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8')
        self.lines = queue.Queue()
        self.events = []
        self.count = 0
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            self.lines.put(json.loads(line))
        self.lines.put(None)

    def send(self, op, **payload):
        self.count += 1
        request_id = str(self.count)
        self.process.stdin.write(json.dumps({'op': op, 'id': request_id, **payload}) + '\n')
        self.process.stdin.flush()
        return request_id

    def call(self, op, expected_error=None, **payload):
        return self.receive(self.send(op, **payload), expected_error)

    def receive(self, request_id, expected_error=None):
        while True:
            message = self.lines.get(timeout=190)
            assert message is not None, 'Windows session manager exited early'
            if message.get('type') == 'result' and message.get('id') == request_id:
                if expected_error:
                    assert expected_error in message.get('error', ''), message
                    return None
                assert not message.get('error'), message
                return message['result']
            self.events.append(message)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.process.stdin.close()
        assert self.process.wait(timeout=190) == 0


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
    with SessionProcess(folder) as studio:
        library = studio.call('library')
        assert {entry['target_id'] for entry in library['extensions']} >= {'azur-promilia', 'samsara-room'}
        assert studio.call('health')['status'] == 'ok'
        windows = studio.call('windows', **identity)
        assert len(windows) == 1, windows
        attached = studio.call('attach', **identity, hwnd=windows[0]['hwnd'])
        for _ in range(25):
            preview = studio.call('preview', session_id=attached['session_id'])
            if preview:
                break
            time.sleep(.2)
        else:
            raise AssertionError('No live frame arrived for the attached game')
        observation = studio.call('observe', session_id=attached['session_id'])
        assert observation['image'] and preview['url'].startswith('file:')
        studio.call('execute', expected_error='已授权', session_id=attached['session_id'], instruction='观察房间')
        studio.call('observe', expected_error='已过期', session_id='old-session')
        if args.infer:
            decision = studio.call('model_test')
            assert decision['submitted'] and not decision.get('error'), decision
            assert len(decision['actions']) == 6 and not decision['slices'], decision
        if args.takeover:
            import win32gui
            from pywinauto import Desktop, keyboard
            assert studio.call('grant')['armed']
            window = Desktop(backend='win32').window(handle=windows[0]['hwnd'])
            window.set_focus()
            deadline = time.monotonic() + 5
            while not any(event.get('type') == 'handoff' and event.get('granted') for event in studio.events):
                remaining = deadline - time.monotonic()
                assert remaining > 0 and win32gui.GetForegroundWindow() == windows[0]['hwnd']
                studio.events.append(studio.lines.get(timeout=remaining))
            request = studio.send('execute', session_id=attached['session_id'], instruction='Observe only. Do not send input.')
            decisions = folder / 'sessions' / attached['session_id'] / 'decisions.jsonl'
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                if decisions.is_file() and any(row.get('request_id') == request for row in map(json.loads, decisions.read_text(encoding='utf-8').splitlines())):
                    break
                time.sleep(.04)
            else:
                raise AssertionError('未观察到在途动作推理')
            keyboard.send_keys('{VK_CONTROL down}{F12 down}')
            time.sleep(.15)
            keyboard.send_keys('{F12 up}{VK_CONTROL up}')
            revoked = studio.receive(request)
            assert not revoked['slices'] and '迟到动作' in revoked.get('error', ''), revoked
            assert any(event.get('reason') == '玩家按 Ctrl+F12 接管' and event.get('released') for event in studio.events), studio.events
        studio.call('finish')
    with SessionProcess(folder) as studio:
        history = studio.call('history')
        assert history[0]['id'] == attached['session_id']
        assert history[0]['manifest']['profile_id'] == args.profile
        replay = studio.call('replay', session_id=attached['session_id'])
        assert replay['video'] and any(event['type'] == 'attached' for event in replay['events'])
    video = folder / 'sessions' / attached['session_id'] / 'recording.mp4'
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
