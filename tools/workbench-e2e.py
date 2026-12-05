"""Drive the real NSH Windows package through its accessibility controls."""
import argparse
import os
from pathlib import Path
import subprocess
import time

from PIL import ImageGrab
from pywinauto import Desktop, keyboard


def until(check, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(.15)
    raise AssertionError(f'等待 Windows 界面超时：{check}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path)
    parser.add_argument('evidence', type=Path)
    args = parser.parse_args()
    root = args.package.resolve(strict=True)
    evidence = args.evidence.resolve(strict=True)
    env = {**os.environ, 'LUMINE_STUDIO_DATA': str(evidence)}
    env.pop('LUMINE_STUDIO_ROOT', None)
    env.pop('LUMINE_CLIENT_ROOT', None)
    process = subprocess.Popen([str(root / 'Lumine Play Studio.exe')], cwd=evidence, env=env)
    try:
        desktop = Desktop(backend='uia')
        window = until(lambda: next(iter(desktop.windows(title='Lumine Play Studio', process=process.pid)), None))
        window.set_focus()

        def texts():
            return [control.window_text() for control in window.descendants(control_type='Text')]

        def button(name):
            return until(lambda: next((item for item in window.descendants(control_type='Button') if item.window_text() == name), None))

        def click(name):
            button(name).click_input()

        def screenshot(name):
            rect = window.rectangle()
            ImageGrab.grab(bbox=(rect.left, rect.top, rect.right, rect.bottom)).save(evidence / name)

        click('游戏库')
        until(lambda: 'Samsara Room' in texts() and '蓝色星原：旅谣' in texts())
        screenshot('library.png')
        click('收起')
        until(lambda: not window.descendants(title='回放时间', control_type='Slider'))
        click('展开')
        until(lambda: window.descendants(title='回放时间', control_type='Slider'))
        click('设置')
        click('检查健康')
        until(lambda: any('模型服务 ok' in value for value in texts()))
        click('读取本地录像')
        click('回放 Samsara Room')
        until(lambda: any('历史回放' in value for value in texts()))
        def loaded_video():
            visible = texts()
            failure = next((value for value in visible if '录像播放失败' in value), None)
            if failure:
                raise AssertionError(failure)
            return '录像已加载' in visible

        until(loaded_video)
        screenshot('replay.png')
        decision = until(lambda: next((item for item in window.descendants(control_type='Button')
                                        if 'Observe only' in item.window_text()), None))
        decision.click_input()
        until(lambda: any('frame_url' in value and 'frames/' in value and 'duration' in value for value in texts()))
        screenshot('decision.png')
        click('回到实时')
        click('聊天')
        edit = until(lambda: next(iter(window.descendants(title='给 Pi 发消息', control_type='Edit')), None))
        edit.click_input()
        keyboard.send_keys('Reply with the exact word READY.', with_spaces=True)
        click('发送')
        until(lambda: 'READY' in texts(), timeout=40)
        screenshot('pi.png')
        print('通过：独立 Windows 包、游戏库、折叠、真实健康检查、原生录像加载、决策记录和真实 Pi 回复')
    finally:
        if process.poll() is None:
            window.close() if 'window' in locals() else process.terminate()
            process.wait(timeout=20)


if __name__ == '__main__':
    main()
