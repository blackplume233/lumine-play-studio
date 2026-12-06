"""Lifecycle and goal ownership for the continuously running input policy."""
from threading import Condition
import time


GOAL_SOURCES = {"strategic_brain", "tactical_ui", "user"}


class MotorRunner:
    def __init__(self, safety_lock):
        self.changed = Condition(safety_lock)
        self.identifier = None
        self.pauses = set()
        self.last_stop_reason = None

    def start(self, identifier):
        self.identifier = identifier
        self.pauses.clear()
        self.last_stop_reason = None
        self.changed.notify_all()

    def stop(self, reason):
        if self.identifier is not None:
            self.identifier = None
            self.pauses.clear()
            self.last_stop_reason = reason
            self.changed.notify_all()

    def pause(self, reason, paused):
        if paused:
            self.pauses.add(reason)
        else:
            self.pauses.discard(reason)
        self.changed.notify_all()

    def snapshot(self):
        state = "stopped" if self.identifier is None else "paused" if self.pauses else "running"
        return {"state": state, "request_id": self.identifier, "pause_reasons": sorted(self.pauses),
                "stop_reason": self.last_stop_reason}

    @staticmethod
    def goal(previous, instruction, source):
        if not isinstance(instruction, str) or not instruction.strip() or len(instruction) > 2000:
            raise ValueError("子目标指令长度无效")
        if not isinstance(source, str) or source not in GOAL_SOURCES:
            raise ValueError("目标来源无效")
        return {"instruction": instruction, "source": source, "updated_at": time.time(),
                "goal_epoch": previous["goal_epoch"] + 1}
