# This file is part of the OneKey Python library.
#
# Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.

"""One Protocol V2 link: message encoding over `proto_link` and its negotiation."""

from __future__ import annotations

import typing as t

from .. import exceptions, messages

if t.TYPE_CHECKING:
    from ..mapping import ProtobufMapping
    from ..protobuf import MessageType
    from ..transport.protolink import ProtoLinkTransport

REQUIRED_V2_MESSAGES = frozenset({
    messages.DeviceInfoGet.MESSAGE_WIRE_TYPE,
    messages.DeviceStatusGet.MESSAGE_WIRE_TYPE,
    messages.DeviceSessionGet.MESSAGE_WIRE_TYPE,
    messages.DeviceSessionAskPin.MESSAGE_WIRE_TYPE,
    messages.DeviceSessionAskPassphrase.MESSAGE_WIRE_TYPE,
})


class LinkState:
    """What the client negotiated on one transport link.

    A link the transport replaced (a new `generation`) must negotiate again:
    nothing agreed on the old link carries over.
    """

    def __init__(self) -> None:
        self.handshaked = False
        self.eventless = False
        # Transport generation the handshake/eventless negotiation belongs to.
        self.generation: int | None = None

    def reset(self) -> None:
        self.handshaked = False
        self.eventless = False
        self.generation = None


def generation_of(transport: ProtoLinkTransport) -> int:
    return getattr(transport, "generation", 0)


def check_protocol_info(proto: messages.ProtocolInfo) -> None:
    if proto.version != 1 or not REQUIRED_V2_MESSAGES.issubset(proto.supported_messages):
        raise exceptions.OneKeyException(
            "Unsupported OneKey Protocol V2 firmware"
        )


def write(transport: ProtoLinkTransport, mapping: ProtobufMapping, msg: MessageType) -> int:
    """Encode and send one message. Returns the frame sequence to await an ACK for."""
    wire_type, payload = mapping.encode(msg)
    return transport.write_message(wire_type, payload)


def read(
    transport: ProtoLinkTransport,
    mapping: ProtobufMapping,
    *,
    timeout: float | None,
    cancelled: t.Callable[[], bool] | None,
    expected_ack_seq: int | None,
) -> MessageType:
    """Read and decode one message."""
    wire_type, payload = transport.read_message(
        timeout=timeout,
        cancelled=cancelled,
        expected_ack_seq=expected_ack_seq,
    )
    try:
        return mapping.decode(wire_type, payload)
    except (ValueError, OSError, KeyError, EOFError) as e:
        # A reply that does not decode leaves the exchange in an unknown state.
        raise exceptions.ProtocolError(f"Malformed OneKey V2 reply (wire type {wire_type})") from e
