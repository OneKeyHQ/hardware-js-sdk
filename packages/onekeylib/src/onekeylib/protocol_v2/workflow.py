# This file is part of the OneKey Python library.
#
# Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.

"""The signing exchange a Protocol V2 wallet session holds open."""

from __future__ import annotations

import threading
import typing as t

if t.TYPE_CHECKING:
    from .sessions import SessionV2


class WorkflowReservation:
    """Keeps one wallet reserved while the device waits for more signing data.

    `session` is the wallet whose multi-message exchange (e.g. SignTx/TxAck) is
    in progress, and `generation` the transport link it runs on. `token`
    identifies one exchange, so cleanup for an old exchange never clears a newer
    one started by the same session.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.session: SessionV2 | None = None
        self.generation: int | None = None
        self.token: object | None = None

    def reserve(self, session: SessionV2, generation: int, *, continuing: bool) -> None:
        """Hold `session` after a reply that asks for more data.

        A new exchange gets a new token; a continuation keeps the running one's.
        """
        with self._lock:
            if not continuing:
                self.token = object()
            self.session = session
            self.generation = generation

    def end(self, token: object | None = None) -> None:
        """Release the reservation. With `token`, only if that exchange still holds it."""
        with self._lock:
            if token is not None and token is not self.token:
                return
            self.session = None
            self.generation = None
            self.token = None
