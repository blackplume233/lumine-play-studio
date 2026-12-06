"""Local Lumine action block parser (no external Lumine2 Python dependency).

Protocol & key mapping adapted from LumineResearch/Lumine2
(`lumine2_client/model/action_protocol.py`, commit 149cc3e, Apache-2.0).
See ../../THIRD_PARTY_NOTICES.md.
"""

import re

OBS_FPS = 5
ACTION_FPS = 30
NUM_CHUNK = ACTION_FPS // OBS_FPS
MAX_MOUSE_DELTA = 10_000
MAX_WHEEL_DELTA = 120

FORMAT_MAPPING = {
    "LB": "LMB",
    "RB": "RMB",
    "MB": "MMB",
    "Zero": "0",
    "One": "1",
    "Two": "2",
    "Three": "3",
    "Four": "4",
    "Five": "5",
    "Six": "6",
    "Seven": "7",
    "Eight": "8",
    "Nine": "9",
    **{c: c.lower() for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"},
    **{f"F{n}": f"f{n}" for n in range(1, 13)},
    "Caps": "capslock",
    "Esc": "esc",
    "Escape": "esc",
    "Alt": "alt",
    "Ctrl": "ctrl",
    "Shift": "shift",
    "LALT": "alt",
    "LCTRL": "ctrl",
    "LSHIFT": "shift",
    "RAlt": "altright",
    "RCtrl": "ctrlright",
    "RShift": "shiftright",
    "Space": "space",
    "Tab": "tab",
    "Backspace": "backspace",
    "Enter": "enter",
    "PrintScreen": "printscreen",
    "Insert": "insert",
    "Delete": "delete",
    "PageUp": "pageup",
    "PageDown": "pagedown",
    "End": "end",
    "Home": "home",
    "Left": "left",
    "Up": "up",
    "Right": "right",
    "Down": "down",
    ";": ";",
    "=": "=",
    ",": ",",
    "-": "-",
    ".": ".",
    "/": "/",
    "`": "`",
    "[": "[",
    "\\": "\\",
    "]": "]",
    "'": "'",
}

_START = "<|action_start|>"
_SEPARATOR = "<|action_sep|>"
_END = "<|action_end|>"
_INTEGER = re.compile(r"[+-]?[0-9]+\Z")
_KEY_NAMES = {name.casefold(): canonical for name, canonical in FORMAT_MAPPING.items()}
_KEY_NAMES.update({canonical.casefold(): canonical for canonical in FORMAT_MAPPING.values()})


def split_evenly(total, chunk_count):
    base, remainder = divmod(abs(total), chunk_count)
    direction = 1 if total >= 0 else -1
    return [direction * (base + (index < remainder)) for index in range(chunk_count)]


def _strip_qwen_thinking(text):
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    if "<think>" in text:
        text = text.rsplit("<think>", 1)[0]
    return text.replace("</think>", "")


def _mouse_components(text):
    tokens = text.split()
    if len(tokens) != 3 or any(_INTEGER.fullmatch(token) is None for token in tokens):
        raise ValueError("Mouse action must contain exactly three integers: dx dy wheel")
    values = tuple(int(token) for token in tokens)
    for name, value, limit in zip(
        ("dx", "dy", "wheel"), values, (MAX_MOUSE_DELTA, MAX_MOUSE_DELTA, MAX_WHEEL_DELTA)
    ):
        if abs(value) > limit:
            raise ValueError(f"Mouse {name} must be between {-limit} and {limit}")
    return values


def _mouse_slices(values, scroll_chunks):
    dx, dy, wheel = values
    scrolls = split_evenly(wheel, scroll_chunks) + [0] * (NUM_CHUNK - scroll_chunks)
    return list(zip(split_evenly(dx, NUM_CHUNK), split_evenly(dy, NUM_CHUNK), scrolls))


def canonical_key(name):
    canonical = _KEY_NAMES.get(name.casefold())
    if canonical is None:
        raise ValueError(f"Unsupported action key: {name!r}")
    return canonical


def parse_output(raw_string):
    if not isinstance(raw_string, str):
        raise ValueError("Model output must be a string")
    if raw_string.count(_START) != 1 or raw_string.count(_END) != 1:
        raise ValueError("Model output must contain exactly one complete action block")
    thought, _, remainder = raw_string.partition(_START)
    body, end_marker, trailing = remainder.partition(_END)
    if not end_marker or trailing.strip():
        raise ValueError("Action block must end with <|action_end|> and no trailing text")
    parts = body.split(_SEPARATOR)
    slices = parts[1:]
    if not 1 <= len(slices) <= NUM_CHUNK:
        raise ValueError(f"Action block must contain between 1 and {NUM_CHUNK} keyboard slices")

    mouse_values = _mouse_components(parts[0])
    if mouse_values[0] == 9999 and 5001 <= mouse_values[1] <= 5999:
        raise ValueError("Legacy semantic UI instructions are not part of the motor protocol")
    keyboards = [[canonical_key(name) for name in keyboard.split()] for keyboard in slices]
    keyboards.extend([] for _ in range(NUM_CHUNK - len(keyboards)))
    actions = list(zip(_mouse_slices(mouse_values, len(slices)), keyboards))

    thought = (
        _strip_qwen_thinking(thought)
        .replace("<|im_start|>", "")
        .replace("<|thought_start|>", "")
        .replace("<|thought_end|>", "")
        .strip()
    )
    return thought, actions
