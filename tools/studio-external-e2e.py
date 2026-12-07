"""Send a read-only CLI prompt to a real Windows Studio and check its chat."""
import argparse
import ctypes
from ctypes.wintypes import HWND
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

from PIL import ImageGrab
from pywinauto import Desktop


def wait_for(check, label, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(.2)
    raise AssertionError(f'等待超时：{label}')


def verify(args):
    package = args.package.resolve(strict=True)
    args.evidence.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix='studio-external-', dir=args.evidence.resolve()))
    data = evidence / 'data'
    data.mkdir()
    settings = {}
    if args.settings:
        saved = json.loads(args.settings.read_text(encoding='utf-8'))
        for field in ('provider', 'model', 'backend', 'ssh_config', 'api_profiles', 'active_api_profile'):
            if field in saved:
                settings[field] = saved[field]
    settings.update(autonomy='advise', allow_external=False)
    preferences = data / 'control-settings.json'
    preferences.write_text(json.dumps(settings), encoding='utf-8')
    env = {**os.environ, 'LUMINE_STUDIO_DATA': str(data)}
    for key in ('LUMINE_STUDIO_ROOT', 'LUMINE_CLIENT_ROOT', 'LUMINE_CONTROL_URL', 'LUMINE_CONTROL_TOKEN',
                'LUMINE_CONTROL_LOCK', 'LUMINE_UI_TOKEN'):
        env.pop(key, None)
    executable = args.studio_exe.resolve(strict=True) if args.studio_exe else package / 'Lumine Play Studio.exe'
    lock = data / 'runtime.json'
    cli_script = args.cli.resolve(strict=True) if args.cli else package / 'services/mcp/dist/cli.js'
    node = package / 'runtime/node.exe'

    def cli(*command, denied=False):
        result = subprocess.run([str(node), str(cli_script), '--lock', str(lock), '--json', *command],
                                env=env, capture_output=True, encoding='utf-8', timeout=25,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        response = json.loads(result.stdout)
        if denied:
            assert result.returncode == 1 and response['ok'] is False, response
            assert response['error']['code'] == 'input_not_authorized', response
            assert response['error']['input_sent'] is False, response
            return response['error']
        assert result.returncode == 0 and response['ok'] is True, response.get('error')
        return response['result']

    process = subprocess.Popen([str(executable)], env=env, cwd=package)
    window = None
    try:
        desktop = Desktop(backend='uia')
        window = wait_for(lambda: next(iter(desktop.windows(title='Lumine Play Studio', process=process.pid)), None),
                          'Studio 窗口', 45)
        wait_for(lock.is_file, 'Studio 发布 runtime.json')
        window.set_focus()

        def find(name, *roles, scope=window):
            return next((item for item in scope.descendants() if item.element_info.control_type in roles
                         and item.window_text() == name), None)

        def control(name, *roles):
            return wait_for(lambda: find(name, *roles), name)

        def click(name, *roles):
            control(name, *(roles or ('Button',))).click_input()

        candidates = cli('window', 'list', '--preset', 'petit-planet/pc-cn')
        assert len(candidates) == 1, '请先启动一个《星布谷地》游戏窗口'
        game = candidates[0]
        click('游戏库', 'TabItem')

        def attach_button():
            heading = find('星布谷地', 'Text')
            node = heading.parent() if heading else None
            while node and node.element_info.control_type != 'Window':
                button = find('附加窗口', 'Button', scope=node)
                if button:
                    return button
                node = node.parent()
            return None

        wait_for(attach_button, '附加《星布谷地》').click_input()
        state = wait_for(lambda: state if (state := cli('diag')).get('session_id') else None, '游戏会话')
        assert state['target']['hwnd'] == game['hwnd']
        session = state['session_id']
        prompt_args = ('agent', 'prompt', '--session-id', session, '--text')
        denied = cli(*prompt_args, '权限探测', denied=True)
        click('环境', 'TabItem')
        click('外部访问')
        click('允许外部 CLI / MCP 执行', 'Button', 'CheckBox')
        click('任务', 'TabItem')
        cli(*prompt_args, '委托探测', denied=True)
        click('委托托管')
        Desktop(backend='win32').window(handle=game['hwnd']).set_focus()
        foreground = ctypes.windll.user32.GetForegroundWindow
        foreground.restype = HWND
        assert foreground() == game['hwnd'], '《星布谷地》未获得前台焦点'

        token = f'STUDIO_PI_{uuid.uuid4().hex[:10].upper()}'
        prompt = f'这是只读验收。不要调用工具或发送输入，只回复以下标记本身，不加任何解释：{token}'
        result = cli(*prompt_args, prompt)
        run_id = result['run_id']

        def finished():
            status = cli('agent', 'status', '--run-id', run_id)
            if status['status'] in ('error', 'cancelled'):
                raise AssertionError(status)
            return status if status['status'] == 'completed' else None

        status = wait_for(finished, 'Pi 结束', 80)
        assert status['caller'] == 'cli'
        journal = data / 'sessions' / session / 'control-events.jsonl'
        turns = [json.loads(line) for line in journal.read_text(encoding='utf-8').splitlines()]
        replies = [row for row in turns if row.get('type') == 'assistant_turn' and row.get('run_id') == run_id]
        assert any(row.get('text') == token for row in replies), '未找到同一 Pi 运行的确切回复'
        assert not any(row.get('input_sent') is True for row in turns), '只读目标发送了输入'
        window.set_focus()
        control('外部委托 · CLI', 'Text')
        control(prompt, 'Text')
        control(token, 'Text')
        rect = window.rectangle()
        ImageGrab.grab(bbox=(rect.left, rect.top, rect.right, rect.bottom)).save(evidence / 'chat.png')
        report = {'studio_pid': process.pid, 'session_id': session, 'run_id': run_id,
                  'status': status['status'], 'reply': token, 'denied': denied['code']}
        (evidence / 'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps(report, ensure_ascii=False), flush=True)
    finally:
        try:
            if process.poll() is None:
                if window:
                    window.close()
                else:
                    process.terminate()
                process.wait(timeout=20)
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)
            preferences.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path, help='含 runtime 与 services 的 Studio 便携包')
    parser.add_argument('evidence', type=Path, help='截图和测试报告目录')
    parser.add_argument('--settings', type=Path, help='复用现有 Pi/SASH 模型设置')
    parser.add_argument('--studio-exe', type=Path, help='使用指定桌面构建，例如 checkout target/release 的可执行文件')
    parser.add_argument('--cli', type=Path, help='与指定 Studio 构建配套的 CLI 入口')
    verify(parser.parse_args())
