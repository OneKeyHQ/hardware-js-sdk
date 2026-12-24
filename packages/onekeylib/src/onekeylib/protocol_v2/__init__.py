# This file is part of the OneKey Python library.
#
# Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.

"""OneKey Protocol V2 client and session for Pro 2 and Neo.

- `client`: `OneKeyClientV2`, which sends requests and keeps the state below.
- `link`: message encoding over `proto_link` and link negotiation.
- `requests`: how each kind of request is treated (seedless, interactive, ...).
- `failures`: failure replies to exceptions.
- `sessions`: `SessionV2` and which wallet a passphrase setting opens.
- `workflow`: the signing exchange a wallet session keeps reserved.
"""

from __future__ import annotations

from .client import OneKeyClientV2
from .link import REQUIRED_V2_MESSAGES
from .sessions import SessionV2

__all__ = ["OneKeyClientV2", "REQUIRED_V2_MESSAGES", "SessionV2"]
