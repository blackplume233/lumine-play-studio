"""Serialize the two input writers under the session safety lock."""
from uuid import uuid4


class InputArbiter:
    """The caller holds the safety lock for every transition and physical write."""

    def __init__(self, release_all):
        self._release_all = release_all
        self.motor = None
        self.semantic = None
        self.parked = False
        self.revision = 0

    def snapshot(self):
        if self.semantic:
            return {"owner": "semantic_ui", "lease_id": self.semantic}
        if self.motor and not self.parked:
            return {"owner": "motor", "lease_id": self.motor}
        return {"owner": "idle", "lease_id": None}

    def begin_motor(self, identifier):
        if self.motor or self.semantic:
            return False
        self.motor = identifier
        self.revision += 1
        return True

    def motor_writable(self, identifier):
        return self.motor == identifier and self.semantic is None and not self.parked

    def park_motor(self, parked):
        if self.parked == parked:
            return True
        self.parked = parked
        self.revision += 1
        return not parked or self.semantic is not None or self._release_all()

    def end_motor(self, identifier):
        if self.motor != identifier:
            return True
        writable = self.semantic is None
        self.motor = None
        self.parked = False
        self.revision += 1
        return not writable or self._release_all()

    def begin_semantic(self):
        if self.semantic:
            return None
        self.revision += 1
        if not self._release_all():
            raise RuntimeError("系统没有释放上一租约的输入")
        self.semantic = uuid4().hex
        return self.semantic

    def end_semantic(self, lease):
        if self.semantic != lease:
            return True
        released = self._release_all()
        self.semantic = None
        self.revision += 1
        return released

    def revoke(self):
        self.semantic = self.motor = None
        self.parked = False
        self.revision += 1
        return self._release_all()
