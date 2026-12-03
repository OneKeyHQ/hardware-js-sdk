import os
import struct
import unittest
from unittest import mock

from onekeylib import btc, client, messages, models
from onekeylib.mapping import DEFAULT_MAPPING
from onekeylib.protocol_v1 import OneKeyClientV1
from onekeylib.transport import Transport, TransportException


class FakeV1Transport(Transport):
    PATH_PREFIX = "fakev1"
    CHUNK_SIZE = 64
    ENABLED = True

    def __init__(self, responses):
        self._chunks = []
        for msg in responses:
            wire_type, payload = DEFAULT_MAPPING.encode(msg)
            raw = b"##" + struct.pack(">HL", wire_type, len(payload)) + payload
            for i in range(0, len(raw), 63):
                chunk = b"?" + raw[i : i + 63]
                self._chunks.append(chunk.ljust(64, b"\x00"))
        self.written = []
        self._opened = 0

    def get_path(self) -> str:
        return "fakev1:1"

    def is_open(self) -> bool:
        return self._opened > 0

    def _open(self) -> None:
        pass

    def _close(self) -> None:
        pass

    def write_chunk(self, chunk: bytes, /) -> None:
        self.written.append(chunk)

    def read_chunk(self, *, timeout=None) -> bytes:
        return self._chunks.pop(0)


class TestProtocolV1(unittest.TestCase):
    def test_v1_classic_features_and_btc_get_address(self):
        features = messages.Features(
            vendor="onekey.so",
            major_version=3,
            minor_version=10,
            patch_version=0,
            device_id="classic1s-dev",
            session_id=b"\x01" * 32,
            initialized=True,
            unlocked=True,
            passphrase_protection=False,
            model="Classic1S",
            internal_model="Classic1S",
            capabilities=[messages.Capability.Bitcoin],
        )
        root_pubkey = messages.PublicKey(
            node=messages.HDNodeType(
                depth=1,
                fingerprint=0x11223344,
                child_num=0x80000000,
                chain_code=b"\x00" * 32,
                public_key=b"\x02" + b"\x01" * 32,
            ),
            xpub="xpub6test",
        )
        transport = FakeV1Transport([
            features,
            features,
            root_pubkey,
            features,
            messages.Address(address="bc1qclassic1saddress"),
        ])
        app = client.AppManifest(app_name="test")
        c = client.get_client(app, transport)
        self.assertIsInstance(c, OneKeyClientV1)
        c.refresh_features()
        self.assertEqual(models.CLASSIC_1S, c.model)

        sess = c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
        addr = btc.get_address(
            sess,
            "Bitcoin",
            [0x80000054, 0x80000000, 0x80000000, 0, 0],
            show_display=False,
            script_type=messages.InputScriptType.SPENDWITNESS,
        )
        self.assertEqual("bc1qclassic1saddress", addr)


def classic1s_features():
    return messages.Features(
        vendor="onekey.so",
        major_version=3,
        minor_version=10,
        patch_version=0,
        session_id=b"\x02" * 32,
        initialized=True,
        model="Classic1S",
        internal_model="Classic1S",
        capabilities=[messages.Capability.Bitcoin],
    )


def trezor_features():
    return messages.Features(
        vendor="trezor.io",
        major_version=2,
        minor_version=8,
        patch_version=0,
        session_id=b"\x03" * 32,
        initialized=True,
        model="T",
    )


class TestDefaultClientDeviceSelection(unittest.TestCase):
    def default_client(self, transports):
        env = {k: v for k, v in os.environ.items() if k != "ONEKEY_PATH"}
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(client, "enumerate_devices", return_value=transports):
            return client.get_default_client("test")

    def test_skips_a_trezor_that_shares_v1_usb_ids(self):
        trezor = FakeV1Transport([trezor_features()])
        onekey = FakeV1Transport([classic1s_features()])
        c = self.default_client([trezor, onekey])
        self.assertIs(onekey, c.transport)

    def test_reports_no_onekey_when_only_a_trezor_is_connected(self):
        with self.assertRaises(TransportException):
            self.default_client([FakeV1Transport([trezor_features()])])

    def test_discovery_skips_a_v1_device_that_never_answers(self):
        from onekeylib.transport import Timeout

        class SilentV1Transport(FakeV1Transport):
            def read_chunk(self, *, timeout=None) -> bytes:
                # A real device that never replies would block a read without a deadline.
                if timeout is None:
                    raise AssertionError("discovery read without a timeout")
                raise Timeout("no reply")

        silent = SilentV1Transport([])
        onekey = FakeV1Transport([classic1s_features()])
        c = self.default_client([silent, onekey])
        self.assertIs(onekey, c.transport)
        # The probe timeout does not outlive discovery.
        self.assertIsNone(c._read_timeout)


class TestV1LogRecords(unittest.TestCase):
    def test_log_records_carry_only_the_session_tag(self):
        import logging

        records = []

        class Collect(logging.Handler):
            def emit(self, record):
                records.append(record)

        logger = logging.getLogger("onekeylib")
        handler = Collect(level=1)
        old_level = logger.level
        logger.addHandler(handler)
        logger.setLevel(1)
        try:
            root_pubkey = messages.PublicKey(
                node=messages.HDNodeType(
                    depth=1,
                    fingerprint=0x11223344,
                    child_num=0x80000000,
                    chain_code=b"\x00" * 32,
                    public_key=b"\x02" + b"\x01" * 32,
                ),
                xpub="xpub6test",
            )
            transport = FakeV1Transport([
                classic1s_features(),
                classic1s_features(),
                root_pubkey,
                classic1s_features(),
                messages.Success(),
            ])
            c = client.get_client(client.AppManifest(app_name="test"), transport)
            c.features
            sess = c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
            sess.close()
        finally:
            logger.removeHandler(handler)
            logger.setLevel(old_level)

        self.assertTrue(sess.is_invalid)
        self.assertTrue(any(r.msg.startswith("Closing session") for r in records))
        tagged = [r for r in records if hasattr(r, "session")]
        self.assertTrue(tagged)
        for record in records:
            # Handlers that export extras or arguments must never get a live session.
            self.assertFalse(isinstance(getattr(record, "session", None), client.Session))
            self.assertFalse(any(isinstance(a, client.Session) for a in (record.args or ())))
        for record in tagged:
            self.assertIsInstance(record.session, str)

    def test_close_failure_log_carries_no_exception(self):
        from onekeylib import exceptions

        transport = FakeV1Transport([
            classic1s_features(),
            classic1s_features(),
            messages.PublicKey(
                node=messages.HDNodeType(
                    depth=1,
                    fingerprint=0x11223344,
                    child_num=0x80000000,
                    chain_code=b"\x00" * 32,
                    public_key=b"\x02" + b"\x01" * 32,
                ),
                xpub="xpub6test",
            ),
            classic1s_features(),
        ])
        c = client.get_client(client.AppManifest(app_name="test"), transport)
        c.features
        sess = c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
        error = exceptions.InvalidSessionError(
            b"\x02" * 32, from_message=classic1s_features()
        )
        with mock.patch.object(client.Session, "call", side_effect=error), \
                self.assertLogs("onekeylib", level="WARNING") as logs:
            sess.close()

        self.assertTrue(sess.is_invalid)
        [record] = [r for r in logs.records if r.msg.startswith("Failed to end session")]
        # The exception keeps the Features reply, so the record must not hold it.
        self.assertEqual(("InvalidSessionError",), record.args)
        self.assertIsNone(record.exc_info)
