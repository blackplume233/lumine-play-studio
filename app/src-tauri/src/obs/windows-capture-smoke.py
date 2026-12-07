"""Exercise real WGC and DXGI in an interactive Windows desktop with an owned animation."""

import argparse
import ctypes as c
from ctypes import wintypes as w
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
from urllib.parse import urlencode


def win_api(dll, name, result, *args):
    function = getattr(dll, name)
    function.restype = result
    function.argtypes = args
    return function


user32 = c.WinDLL('user32', use_last_error=True)
kernel32 = c.WinDLL('kernel32', use_last_error=True)
winmm = c.WinDLL('winmm')
get_times = win_api(kernel32, 'GetProcessTimes', w.BOOL, w.HANDLE, *[c.POINTER(w.FILETIME)] * 4)
get_current_process = win_api(kernel32, 'GetCurrentProcess', w.HANDLE)
find_window = win_api(user32, 'FindWindowW', w.HWND, w.LPCWSTR, w.LPCWSTR)
monitor_from_window = win_api(user32, 'MonitorFromWindow', w.HMONITOR, w.HWND, w.DWORD)
get_client_rect = win_api(user32, 'GetClientRect', w.BOOL, w.HWND, c.POINTER(w.RECT))
client_to_screen = win_api(user32, 'ClientToScreen', w.BOOL, w.HWND, c.POINTER(w.POINT))


def process_times(handle):
    values = [w.FILETIME() for _ in range(4)]
    if not get_times(handle, *(c.byref(value) for value in values)):
        raise c.WinError(c.get_last_error())
    return [(value.dwHighDateTime << 32) | value.dwLowDateTime for value in values]


def animate():
    win_api(user32, 'SetProcessDpiAwarenessContext', w.BOOL, w.HANDLE)(-4)
    winmm.timeBeginPeriod(1)
    root = tk.Tk()
    try:
        title = 'Lumine OBS benchmark ' + secrets.token_hex(4)
        root.title(title)
        width = min(1920, root.winfo_screenwidth() - 100)
        height = min(1080, root.winfo_screenheight() - 140)
        root.geometry(f'{width}x{height}+32+32')
        root.attributes('-topmost', True)
        canvas = tk.Canvas(root, highlightthickness=0, background='#142b4c')
        canvas.pack(fill='both', expand=True)
        bands = [canvas.create_rectangle(0, 0, 0, 0, width=0, fill=color)
                 for color in ('#f24b36', '#77df75', '#619bf4', '#ffc963')]
        marker = canvas.create_text(width // 2, height // 2, fill='white', font=('Arial', 40))
        root.update()
        hwnd = find_window(None, title)
        if not hwnd:
            raise RuntimeError('Test window has no HWND')
        creation, _, _, _ = process_times(get_current_process())
        bounds = w.RECT()
        origin = w.POINT()
        if not get_client_rect(hwnd, c.byref(bounds)) or not client_to_screen(hwnd, c.byref(origin)):
            raise c.WinError(c.get_last_error())
        print(json.dumps(dict(hwnd=hwnd, pid=os.getpid(), title=title,
                              started=(creation - 116444736000000000) / 10_000_000,
                              hmonitor=monitor_from_window(hwnd, 2),
                              client_bbox=[origin.x, origin.y, origin.x + bounds.right,
                                           origin.y + bounds.bottom])), flush=True)
        start = time.perf_counter()
        previous = -1

        def paint():
            nonlocal previous
            frame = int((time.perf_counter() - start) * 120)
            if previous != frame:
                previous = frame
                for index, band in enumerate(bands):
                    shift = (frame * (11 + index * 3)) % width
                    canvas.coords(band, shift - width // 3, index * height // 4,
                                  shift + width // 5, (index + 1) * height // 4)
                canvas.itemconfigure(marker, text=f'{frame:06d}')
            root.after(2, paint)

        def wait_for_close():
            sys.stdin.buffer.read()
            closing.set()

        def check_closed():
            if closing.is_set():
                root.destroy()
            else:
                root.after(100, check_closed)

        closing = threading.Event()
        threading.Thread(target=wait_for_close, daemon=True).start()
        check_closed()
        paint()
        root.mainloop()
    finally:
        winmm.timeEndPeriod(1)


def startup(process):
    rows = []
    reader = threading.Thread(target=lambda: rows.append(process.stdout.readline()), daemon=True)
    reader.start()
    reader.join(10)
    if not rows or not rows[0]:
        raise RuntimeError(f'{Path(process.args[0]).name} did not emit startup JSON')
    return json.loads(rows[0])


def finish(process, timeout=90):
    process.stdin.close()
    try:
        return process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        raise


def get(port, path, token=None, **query):
    if token is not None:
        query['token'] = token
    request = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    request.request('GET', f'{path}?{urlencode(query)}')
    return request, request.getresponse()


def status(port, token):
    request, response = get(port, '/status', token)
    try:
        assert response.status == 200, response.status
        return json.load(response)
    finally:
        request.close()


def read_stream(port, token, observations, ready, stop, errors):
    try:
        request, response = get(port, '/stream', token)
        with response:
            assert response.status == 200 and response.getheader('content-type').startswith('multipart/'), response.status
            while not stop.is_set():
                boundary = response.readline().strip()
                if boundary in (b'', b'--lumine-frame--'):
                    if stop.is_set():
                        return
                    raise RuntimeError('MJPEG ended unexpectedly')
                assert boundary == b'--lumine-frame', boundary
                headers = http.client.parse_headers(response)
                assert headers['content-type'] == 'image/jpeg'
                frame = json.loads(headers['x-lumine-frame'])
                jpeg = response.read(int(headers['content-length']))
                assert jpeg.startswith(b'\xff\xd8') and jpeg.endswith(b'\xff\xd9')
                assert response.read(2) == b'\r\n'
                assert not observations or frame['frame_id'] > observations[-1][1]
                observations.append((time.perf_counter(), frame['frame_id'], frame['captured_at']))
                ready.set()
        request.close()
    except Exception as error:
        if not stop.is_set():
            errors.append(str(error) or repr(error))
            ready.set()


def evidence(port, token, directory):
    for query in ({}, {'evidence': '1'}):
        request, response = get(port, '/latest.jpg', token, **query)
        try:
            assert response.status == 200, response.status
            assert response.getheader('content-type') == 'image/jpeg'
            frame = json.loads(response.getheader('x-lumine-frame'))
            jpeg = response.read()
            assert jpeg.startswith(b'\xff\xd8') and jpeg.endswith(b'\xff\xd9')
            if query:
                assert (directory / frame['file']).read_bytes() == jpeg
        finally:
            request.close()


def percentile(samples, percent):
    return sorted(samples)[min(len(samples) - 1, int(len(samples) * percent))]


def check_recording(ffmpeg, directory):
    rows = [json.loads(line) for line in (directory / 'frames.jsonl').read_text().splitlines()]
    assert len(rows) > 5, len(rows)
    rate = (len(rows) - 1) / (rows[-1]['elapsed'] - rows[0]['elapsed'])
    assert 4.5 <= rate <= 5.5, rate
    assert list((directory / 'segments').glob('*.mp4'))
    subprocess.run([ffmpeg, '-v', 'error', '-xerror', '-i', str(directory / 'recording.mp4'),
                    '-map', '0:v:0', '-fps_mode', 'passthrough', '-enc_time_base', '1:1000',
                    '-f', 'null', '-'], check=True, timeout=90)
    return round(rate, 2)


def measure(binary, ffmpeg, directory, label, source, seconds, backend):
    directory = directory / label
    directory.mkdir()
    token = secrets.token_hex(32)
    process = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    stream = None
    stop = threading.Event()
    try:
        config = dict(origin_unix_ms=time.time() * 1000, session_id=label,
                      directory=str(directory), ffmpeg=ffmpeg, token=token, **source)
        process.stdin.write((json.dumps(config) + '\n').encode())
        process.stdin.flush()
        port = startup(process)['port']
        request, response = get(port, '/status')
        assert response.status == 403, response.status
        response.read()
        request.close()
        observations, errors = [], []
        ready = threading.Event()
        stream = threading.Thread(target=read_stream, args=(port, token, observations, ready, stop, errors), daemon=True)
        stream.start()
        if not ready.wait(10) or errors:
            raise RuntimeError(f'MJPEG unavailable: {errors}, {status(port, token)}')
        deadline = time.perf_counter() + 8
        while True:
            row = status(port, token)
            if row['latest'] and row['capture_backend'] == backend:
                break
            if time.perf_counter() >= deadline:
                raise RuntimeError(f'No fresh {backend} evidence: {row}')
            time.sleep(0.1)
        evidence(port, token, directory)
        time.sleep(1.2)
        start_cpu = sum(process_times(int(process._handle))[2:])
        start = time.perf_counter()
        samples = []
        for index in range(seconds * 8):
            time.sleep(max(0, start + (index + 1) / 8 - time.perf_counter()))
            samples.append(status(port, token))
        end = time.perf_counter()
        cpu = (sum(process_times(int(process._handle))[2:]) - start_cpu) / 100_000 / (end - start)
        assert not errors, errors
        assert all(row['capture_backend'] == backend for row in samples), samples
        sent = [observation for observation in observations if start <= observation[0] <= end]
        assert sent, 'No MJPEG frames in measurement interval'
        sent_per_second = [0] * seconds
        for received, _, _ in sent:
            bucket = int(received - start)
            if bucket < seconds:
                sent_per_second[bucket] += 1
        assert samples[-1]['unique_frames'] > samples[0]['unique_frames'], 'No visible content change'
        ages = [row['frame_age_ms'] for row in samples]
        assert all(age is not None for age in ages), ages
        result = dict(mode=label, backend=backend,
                      fps_p50=statistics.median(row['fps'] for row in samples),
                      fps_p05=percentile([row['fps'] for row in samples], 0.05),
                      preview_fps_p50=statistics.median(row['preview_fps'] for row in samples),
                      preview_fps_p05=percentile([row['preview_fps'] for row in samples], 0.05),
                      mjpeg_fps=round(len(sent) / (end - start), 2),
                      mjpeg_fps_p50=statistics.median(sent_per_second),
                      mjpeg_fps_p05=percentile(sent_per_second, 0.05),
                      frame_age_ms_p50=statistics.median(ages), frame_age_ms_p95=percentile(ages, 0.95),
                      cpu_percent_of_one_core=round(cpu, 2),
                      jpeg_size=[samples[-1]['latest'][key] for key in ('width', 'height')],
                      seconds=seconds)
        if 'target' in samples[-1]:
            result['target'] = samples[-1]['target']
        if 'target' in source:
            assert result['target']['kind'] == source['target']['kind'], result
        if source.get('target', {}).get('kind') == 'display':
            target = source['target']
            for selector in ('index', 'device_name'):
                if selector in target:
                    assert samples[-1]['target'][selector] == target[selector], samples[-1]
            expected = target.get('region', samples[-1]['target']['bounds'])
            assert samples[-1]['latest']['client_bbox'] == expected, samples[-1]
    finally:
        stop.set()
        exit_code = finish(process)
        if stream is not None:
            stream.join(6)
    assert exit_code == 0, exit_code
    result['archive_fps'] = check_recording(ffmpeg, directory)
    print(json.dumps(result), flush=True)
    (directory / 'metrics.json').write_text(json.dumps(result, indent=2) + '\n')
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline', type=Path)
    parser.add_argument('--obs', type=Path)
    parser.add_argument('--ffmpeg', default=shutil.which('ffmpeg'))
    parser.add_argument('--seconds', type=int, default=8)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if not (args.baseline or args.obs) or not args.ffmpeg or args.seconds < 4:
        parser.error('Provide --baseline or --obs, FFmpeg, and at least four sample seconds')
    output = args.output.resolve() if args.output else Path(tempfile.mkdtemp(prefix='lumine-obs-smoke-'))
    output.mkdir(parents=True, exist_ok=True)
    fixture = subprocess.Popen([sys.executable, __file__, '--animate'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    errors = []
    try:
        window = startup(fixture)
        identity = {key: window[key] for key in ('hwnd', 'pid', 'started')}
        if args.baseline:
            baseline = args.baseline.resolve()
            print(json.dumps(dict(baseline_sha256=hashlib.sha256(baseline.read_bytes()).hexdigest(),
                                  client_bbox=window['client_bbox'])), flush=True)
            measure(str(baseline), args.ffmpeg, output, 'baseline-window', identity, args.seconds, 'wgc')
        if args.obs:
            obs = str(args.obs.resolve())
            targets = json.loads(subprocess.check_output([obs, '--list-targets'], timeout=15))
            listed_window = next(item for item in targets['windows'] if item['hwnd'] == window['hwnd'])
            assert all(listed_window[key] == value for key, value in identity.items()), listed_window
            display = next(item for item in targets['displays'] if item['hmonitor'] == window['hmonitor'])
            bounds = window['client_bbox']
            region = [bounds[0] + 20, bounds[1] + 20, bounds[2] - 20, bounds[3] - 20]
            cases = [
                ('window-30', identity, 'wgc'),
                ('window-60', {'target': {'kind': 'window', **identity}, 'target_fps': 60}, 'wgc'),
                ('display-30', {'target': {'kind': 'display', 'index': display['index']}, 'target_fps': 30}, 'dxgi'),
                ('display-60', {'target': {'kind': 'display', 'device_name': display['device_name']}, 'target_fps': 60}, 'dxgi'),
                ('display-region-60', {'target': {'kind': 'display', 'index': display['index'], 'region': region}, 'target_fps': 60}, 'dxgi'),
            ]
            for label, config, backend in cases:
                result = measure(obs, args.ffmpeg, output, label, config, args.seconds, backend)
                target_fps = config.get('target_fps', 30)
                if min(result['fps_p50'], result['preview_fps_p50']) < target_fps:
                    errors.append(f'{label} source or preview median below {target_fps} FPS')
                # Quantization and occasional desktop stalls affect actual client delivery.
                if min(result['mjpeg_fps'], result['mjpeg_fps_p50']) < target_fps - 1:
                    errors.append(f'{label} MJPEG mean or median more than 1 FPS below the target')
                if min(result['fps_p05'], result['preview_fps_p05'], result['mjpeg_fps_p05']) < target_fps * 0.8:
                    errors.append(f'{label} lower-tail throughput below 80% of target')
                if result['frame_age_ms_p95'] > 2000 / target_fps + 10:
                    errors.append(f'{label} frame age P95 exceeds two frame periods plus 10 ms')
        assert not errors, errors
    finally:
        finish(fixture, 10)
        print(f'Local evidence: {output}', flush=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--animate']:
        animate()
    else:
        main()
