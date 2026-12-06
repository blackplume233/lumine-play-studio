"""Infer interaction changes from existing capture and motor signals."""
from PIL import Image


def center_signature(frame):
    w, h = frame.size
    region = (w // 4, h // 4, w - w // 4, h - h // 4)
    return frame.crop(region).convert("L").resize((16, 9), Image.Resampling.BOX).tobytes()


class LocalEventDetector:
    def __init__(self):
        self.visible = None
        self.previous = None
        self.static_frames = 0
        self.idle_steps = 0
        self.stalled = False

    def observe(self, signature, visible, moving):
        events = []
        if visible is not None:
            if self.visible is not None and self.visible != visible:
                events.append(("cursor_visibility_changed", "cursor_visibility"))
            self.visible = visible
        fixed = (self.previous is not None and signature is not None
                 and sum(abs(a - b) for a, b in zip(self.previous, signature)) <= 144)
        self.previous = signature
        self.static_frames = self.static_frames + 1 if moving and fixed else 0
        if self.static_frames == 3 and not self.stalled:
            self.stalled = True
            events.append(("motor_stalled", "local_frame_delta"))
        if moving and not fixed:
            self.stalled = False
        return events

    def motor_step(self, idle):
        self.idle_steps = self.idle_steps + 1 if idle else 0
        if self.idle_steps == 2 and not self.stalled:
            self.stalled = True
            return ("motor_stalled", "no_input")
        return None
