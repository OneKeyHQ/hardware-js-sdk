# This file is part of the OneKey Python library.
#
# Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.

"""Protocol V2 wallet sessions: the session object and which wallet to open."""

from __future__ import annotations

import typing as t
import unicodedata
import uuid

from .. import client, exceptions, messages

if t.TYPE_CHECKING:
    from .client import OneKeyClientV2


class SessionV2(client.Session["OneKeyClientV2", t.Optional[str]]):
    """Protocol V2 wallet session compatible with `onekeylib.btc` workflows.

    Exposes an opaque local correlation ID (`session.id`); raw firmware
    session identifiers stay internal to the client.
    """

    def __init__(
        self,
        client: "OneKeyClientV2",
        *,
        firmware_session_id: bytes | None,
        btc_test_address: str | None = None,
        attach_pin: bool = False,
        root_fingerprint: bytes | None = None,
    ) -> None:
        opaque_id = uuid.uuid4().hex if firmware_session_id is not None else None
        super().__init__(client, opaque_id, root_fingerprint=root_fingerprint)
        self._firmware_session_id = firmware_session_id
        self._btc_test_address = btc_test_address
        self.attach_pin = attach_pin

    @property
    def seedless(self) -> bool:
        return self._firmware_session_id is None

    @property
    def btc_test_address(self) -> str | None:
        """Public identity of the wallet this session opened.

        Firmware derives it from the wallet seed, so two sessions with the same
        value are the same wallet. It is not an address the wallet uses.
        """
        return self._btc_test_address

    def close(self) -> None:
        self.client._retire_session(self)


def passphrase_request(
    passphrase: str | client.PassphraseSetting | None,
    status: messages.DeviceStatus,
) -> tuple[messages.DeviceSessionAskPassphrase, float] | None:
    """The passphrase request (and its timeout) that selects the wallet to open.

    Returns None when the wallet the unlock selected opens as it is. Raises when
    the setting cannot apply to the device's state. `PassphraseSetting.NONE`
    opens no wallet and is handled by the caller.
    """
    attach_pin = status.unlocked_by_attach_to_pin is True
    if passphrase is client.PassphraseSetting.STANDARD_WALLET:
        if attach_pin:
            raise exceptions.OneKeyException(
                "Device is unlocked with Attach PIN; lock and unlock with Main PIN for the standard wallet."
            )
        if status.passphrase_enabled:
            return messages.DeviceSessionAskPassphrase(
                passphrase="",
                on_device=False,
                seed_domains=[1],
            ), 30.0
    elif passphrase is client.PassphraseSetting.ON_DEVICE:
        if attach_pin or not status.passphrase_enabled:
            raise exceptions.OneKeyException(
                "On-device passphrase entry requires Main PIN unlock with passphrase protection enabled."
            )
        return messages.DeviceSessionAskPassphrase(
            on_device=True,
            seed_domains=[1],
        ), 120.0
    elif isinstance(passphrase, str):
        normalized = unicodedata.normalize("NFKD", passphrase)
        if attach_pin:
            raise exceptions.OneKeyException(
                "Cannot supply a passphrase while unlocked with Attach PIN."
            )
        if normalized and not status.passphrase_enabled:
            raise exceptions.OneKeyException(
                "Passphrase protection is disabled on this device."
            )
        if status.passphrase_enabled:
            return messages.DeviceSessionAskPassphrase(
                passphrase=normalized,
                on_device=False,
                seed_domains=[1],
            ), 30.0
    elif passphrase is client.PassphraseSetting.AUTO:
        if not attach_pin and status.passphrase_enabled:
            return messages.DeviceSessionAskPassphrase(
                on_device=True,
                seed_domains=[1],
            ), 120.0
    return None


def is_complete(opened: messages.DeviceSession) -> bool:
    """Whether a newly opened session reply names a usable Bitcoin wallet."""
    return bool(opened.session_id and opened.btc_test_address and 1 in opened.seed_domains)


def resumes(session: SessionV2, resumed: messages.DeviceSession) -> bool:
    """Whether a resume reply restored exactly the wallet `session` opened."""
    return bool(
        resumed.session_id
        and resumed.session_id == session._firmware_session_id
        and resumed.btc_test_address == session._btc_test_address
        and 1 in resumed.seed_domains
    )
