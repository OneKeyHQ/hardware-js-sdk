# This file is part of the OneKey Python library.
#
# Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.

"""How the Protocol V2 client treats each kind of request."""

from __future__ import annotations

from .. import messages

# Messages sent mid-workflow (e.g. during SignTx) that must not be interrupted
# by management status/session queries.
MID_WORKFLOW_MESSAGES = (messages.TxAck, messages.PaymentRequest, messages.ButtonAck)

# Management requests. Their Failure subcodes are not wallet-session subcodes,
# so subcode 1 does not mean cancellation for them.
MANAGEMENT_REQUESTS = (
    messages.V2Ping,
    messages.ProtocolInfoRequest,
    messages.DeviceInfoGet,
    messages.DeviceStatusGet,
)
SESSION_REQUESTS = (
    messages.DeviceSessionGet,
    messages.DeviceSessionAskPin,
    messages.DeviceSessionAskPassphrase,
)
# Messages a seedless session may send: nothing here reaches a wallet seed.
# VerifyMessage checks a public address and signature only.
SEEDLESS_MESSAGES = (
    messages.Cancel,
    messages.LockDevice,
    messages.VerifyMessage,
    *MANAGEMENT_REQUESTS,
)

# Requests that can wait for the user on the device. A host cancel during one
# of them sends Cancel so the device leaves its prompt.
INTERACTIVE_REQUESTS = (
    messages.DeviceSessionAskPin,
    messages.DeviceSessionAskPassphrase,
    messages.GetPublicKey,
    messages.GetAddress,
    messages.SignMessage,
    messages.VerifyMessage,
    messages.SignTx,
    messages.TxAck,
    messages.ButtonAck,
)
