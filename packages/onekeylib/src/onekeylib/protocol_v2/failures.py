# This file is part of the OneKey Python library.
#
# Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.

"""Turn Protocol V2 failure replies into onekeylib exceptions."""

from __future__ import annotations

import re
import typing as t

from .. import exceptions, messages
from .requests import MANAGEMENT_REQUESTS, SESSION_REQUESTS

if t.TYPE_CHECKING:
    from ..protobuf import MessageType

_FAILURE_PROCESS_ERROR = 5
# firmware-pro2: DeviceSessionErrorCode (session requests) and
# app/utils/protocol.py SUBCODE_USER_CANCELLED (wallet requests) both use 1.
_SUBCODE_USER_CANCELLED = 1
_SUBCODE_INVALID_SESSION = 2

# Older Protocol V2 firmware may omit the cancellation subcode. Keep the same
# narrow message fallback as packages/core DeviceCommands.ts.
_LEGACY_CANCEL_MESSAGE = re.compile(
    r"^(?:cancel(?:led|ed)(?: on device)?|confirm dismissed|update cancel(?:led|ed)"
    r"|user cancel(?:led|ed)(?:\s+.*)?)$",
    re.IGNORECASE,
)


def is_cancel_failure(request: MessageType, failure: messages.V2Failure) -> bool:
    if failure.code != _FAILURE_PROCESS_ERROR:
        return False
    if failure.subcode is None:
        return bool(_LEGACY_CANCEL_MESSAGE.match((failure.message or "").strip()))
    if failure.subcode == _SUBCODE_USER_CANCELLED:
        return not isinstance(request, MANAGEMENT_REQUESTS)
    return False


def failure_error(request: MessageType, resp: MessageType) -> exceptions.OneKeyException | None:
    """The exception for a failure reply to `request`, or None for any other reply.

    `request` is the request that started the exchange: a reply to a ButtonAck
    relay still answers that request.
    """
    if isinstance(resp, messages.V2Failure):
        if is_cancel_failure(request, resp):
            return exceptions.Cancelled(resp.message or "Cancelled on device")
        if (
            isinstance(request, SESSION_REQUESTS)
            and resp.code == _FAILURE_PROCESS_ERROR
            and resp.subcode == _SUBCODE_INVALID_SESSION
        ):
            return exceptions.InvalidSessionError(None)
        return exceptions.OneKeyFailure(
            messages.Failure(
                code=messages.FailureType.ProcessError,
                message=resp.message or f"OneKey V2 failure ({resp.code}:{resp.subcode})",
            )
        )
    if isinstance(resp, messages.Failure):
        if resp.code == messages.FailureType.ActionCancelled:
            return exceptions.Cancelled(resp.message or "Cancelled on device")
        return exceptions.OneKeyFailure(resp)
    return None
