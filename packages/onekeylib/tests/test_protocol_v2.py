import secrets
import unittest
from unittest import mock

from onekeylib import btc, client, exceptions, messages, models, tools
from onekeylib.mapping import DEFAULT_MAPPING
from onekeylib.protocol_v2 import OneKeyClientV2
from onekeylib.transport import TransportClosed, TransportException
from onekeylib.transport.protolink import ProtoLinkTransport
from onekeylib.transport.udp import UdpTransport

SUPPORTED_V2 = [60200, 60600, 60602, 61200, 61202, 61203]

# Generated per run: no wallet session ID is stored in the source.
TEST_SESSION_ID = secrets.token_bytes(32)


class FakeProtoLinkTransport(ProtoLinkTransport):
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []
        self._opened = 0
        self.closed = False
        self._seq = 0

    def get_path(self) -> str:
        return "onekey:1:1"

    def is_open(self) -> bool:
        return not self.closed

    def _open(self) -> None:
        self.closed = False

    def _close(self) -> None:
        self.closed = True

    def write_message(self, wire_type: int, payload: bytes) -> int:
        self._seq = (self._seq % 255) + 1
        self.requests.append(DEFAULT_MAPPING.decode(wire_type, payload))
        return self._seq

    def read_message(self, *, timeout=120.0, cancelled=None, expected_ack_seq=None):
        return DEFAULT_MAPPING.encode(self.responses.pop(0))


def make_status(**kwargs):
    fields = dict(
        device_id="pro2-dev-1",
        init_states=True,
        unlocked=True,
        passphrase_enabled=False,
        unlocked_by_attach_to_pin=False,
    )
    fields.update(kwargs)
    return messages.DeviceStatus(**fields)


def make_session_msg(**kwargs):
    fields = dict(
        session_id=TEST_SESSION_ID,
        btc_test_address="1OneKeyTestWalletAddr",
        seed_domains=[1],
    )
    fields.update(kwargs)
    return messages.DeviceSession(**fields)


class TestProtocolV2(unittest.TestCase):
    def make_client(self, extra_responses=(), *, device_type=7, status=None):
        responses = [
            messages.V2Success(message="handshake"),
            messages.ProtocolInfo(
                version=1,
                build_fingerprint="app__pro2",
                supported_messages=SUPPORTED_V2,
            ),
            messages.DeviceInfo(
                protocol_version=1,
                hw=messages.DeviceHardwareInfo(device_type=device_type, serial_no="P2D34J0018B"),
            ),
            status or make_status(),
            *extra_responses,
        ]
        transport = FakeProtoLinkTransport(responses)
        app = client.AppManifest(app_name="test")
        c = client.get_client(app, transport)
        self.assertIsInstance(c, OneKeyClientV2)
        return c, transport

    def test_pro2_and_neo_features_and_v2_ping(self):
        for dev_type, expected_model in ((7, models.PRO_2), (8, models.NEO)):
            with self.subTest(device_type=dev_type):
                c, transport = self.make_client(
                    device_type=dev_type,
                    extra_responses=[messages.V2Success(message="pong")],
                )
                # Reading .features directly uses V2 _get_features() without V1 GetFeatures
                features = c.features
                self.assertEqual(expected_model, c.model)
                self.assertEqual("onekey.so", features.vendor)
                self.assertEqual("pro2-dev-1", features.device_id)
                self.assertTrue(features.initialized)
                self.assertEqual("P2D34J0018B", c.serial_no)
                self.assertEqual("pong", c.ping("hello"))

    def test_attach_pin_unlock_via_pin_any_and_explicit_standard_rejection(self):
        c, transport = self.make_client(
            extra_responses=[
                make_status(unlocked=False, passphrase_enabled=None, unlocked_by_attach_to_pin=None),
                messages.V2Success(),
                make_status(unlocked=True, passphrase_enabled=True, unlocked_by_attach_to_pin=True),
                # refresh_features() after unlock
                messages.DeviceInfo(
                    protocol_version=1,
                    hw=messages.DeviceHardwareInfo(device_type=7, serial_no="P2D34J0018B"),
                ),
                make_status(unlocked=True, passphrase_enabled=True, unlocked_by_attach_to_pin=True),
                make_session_msg(),
                # Explicit STANDARD_WALLET request while Attach PIN active
                make_status(unlocked=True, passphrase_enabled=True, unlocked_by_attach_to_pin=True),
            ]
        )
        sess = c.get_session(passphrase=client.PassphraseSetting.AUTO)
        self.assertTrue(sess.attach_pin)
        # Session exposes opaque local ID, not raw firmware bytes
        self.assertIsInstance(sess.id, str)
        ask_pins = [r for r in transport.requests if isinstance(r, messages.DeviceSessionAskPin)]
        self.assertEqual(1, len(ask_pins))
        self.assertEqual(int(messages.OneKeyPinType.ANY), ask_pins[0].type)
        self.assertFalse(any(isinstance(r, messages.DeviceSessionAskPassphrase) for r in transport.requests))

        with self.assertRaises(exceptions.OneKeyException):
            c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)

    def test_btc_get_address_resumes_session_and_device_cancel_preserves_link(self):
        c, transport = self.make_client(
            extra_responses=[
                make_status(),
                make_session_msg(),
                # btc.get_address call: status + DeviceSessionGet resume + ButtonRequest + Address
                make_status(),
                make_session_msg(),
                messages.ButtonRequest(),
                messages.Address(address="bc1qonekeytestaddress"),
                # Second call cancelled on device: status + resume + V2Failure cancel
                make_status(),
                make_session_msg(),
                messages.V2Failure(code=5, subcode=1, message="User cancelled"),
            ]
        )
        sess = c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
        with sess:
            addr = btc.get_address(
                sess,
                "Bitcoin",
                [0x80000054, 0x80000000, 0x80000000, 0, 0],
                show_display=True,
                script_type=messages.InputScriptType.SPENDWITNESS,
            )
            self.assertEqual("bc1qonekeytestaddress", addr)
            self.assertTrue(any(isinstance(r, messages.ButtonAck) for r in transport.requests))

            with self.assertRaises(exceptions.Cancelled):
                btc.get_address(
                    sess,
                    "Bitcoin",
                    [0x80000054, 0x80000000, 0x80000000, 0, 1],
                    show_display=True,
                    script_type=messages.InputScriptType.SPENDWITNESS,
                )
            self.assertFalse(any(isinstance(r, messages.Cancel) for r in transport.requests))
            self.assertFalse(transport.closed)


class TestBtcToolsAndSecurityRegressions(unittest.TestCase):
    def test_from_json_preserves_exact_satoshis(self):
        tx = btc.from_json({
            "version": 2,
            "locktime": 0,
            "vin": [],
            "vout": [{"value": 0.29, "scriptPubKey": {"hex": "0014" + "11" * 20}}],
        })
        self.assertEqual(29000000, tx.bin_outputs[0].amount)

    def test_compress_pubkey_and_bc_address(self):
        uncompressed = b"\x04" + b"\x11" * 32 + b"\x22" * 32
        compressed = tools.compress_pubkey(uncompressed)
        self.assertEqual(33, len(compressed))
        self.assertEqual(0x02, compressed[0])
        self.assertEqual(
            tools.public_key_to_bc_address(compressed, 0, compress=False),
            tools.public_key_to_bc_address(uncompressed, 0, compress=True),
        )

    def test_udp_transport_rejects_non_loopback(self):
        udp = UdpTransport("192.0.2.1:21324")
        with self.assertRaises(TransportException):
            udp._open()


class TestProtocolV2ReviewRegressions(TestProtocolV2):
    def open_standard_session(self, extra_responses=()):
        c, transport = self.make_client(
            extra_responses=[make_status(), make_session_msg(), *extra_responses]
        )
        return c, transport, c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)

    def get_address(self, sess, index=0):
        return btc.get_address(
            sess,
            "Bitcoin",
            [0x80000054, 0x80000000, 0x80000000, 0, index],
            script_type=messages.InputScriptType.SPENDWITNESS,
        )

    def test_subcode_free_process_error_is_not_cancellation(self):
        c, transport, sess = self.open_standard_session([
            make_status(),
            make_session_msg(),
            messages.V2Failure(code=5, message="Not enough funds"),
        ])
        with sess:
            with self.assertRaises(exceptions.OneKeyFailure) as ctx:
                self.get_address(sess)
            # A complete failure response keeps the link open and sends no Cancel.
            self.assertFalse(transport.closed)
        self.assertNotIsInstance(ctx.exception, exceptions.Cancelled)
        self.assertEqual("Not enough funds", ctx.exception.message)
        self.assertFalse(any(isinstance(r, messages.Cancel) for r in transport.requests))

    def test_legacy_subcode_free_cancel_message_is_cancellation(self):
        c, transport, sess = self.open_standard_session([
            make_status(),
            make_session_msg(),
            messages.V2Failure(code=5, message="Cancelled"),
        ])
        with sess:
            with self.assertRaises(exceptions.Cancelled):
                self.get_address(sess)

    def test_management_subcode_one_is_not_cancellation(self):
        c, transport = self.make_client(
            extra_responses=[messages.V2Failure(code=5, subcode=1, message="Busy")]
        )
        c.features
        with self.assertRaises(exceptions.OneKeyFailure) as ctx:
            c.ping("hello")
        self.assertNotIsInstance(ctx.exception, exceptions.Cancelled)

    def test_ping_keeps_shared_signature(self):
        c, transport = self.make_client(extra_responses=[messages.V2Success(message="pong")])
        c.features
        self.assertEqual("pong", c.ping("hello", timeout=2.0))
        with self.assertRaises(exceptions.OneKeyException):
            c.ping("hello", button_protection=True)

    def test_session_ref_with_explicit_wallet_selector_is_rejected_before_io(self):
        c, transport, sess = self.open_standard_session()
        sent = len(transport.requests)
        with self.assertRaises(ValueError):
            c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET, session_ref=sess.id)
        self.assertEqual(sent, len(transport.requests))

    def test_closed_session_is_retired(self):
        c, transport, sess = self.open_standard_session([make_status()])
        ref = sess.id
        sess.close()
        self.assertNotIn(ref, c._sessions)
        self.assertIsNone(c._active_session)
        sent = len(transport.requests)
        with self.assertRaises(exceptions.InvalidSessionError):
            c.get_session(session_ref=ref)
        self.assertFalse(
            any(isinstance(r, messages.DeviceSessionGet) for r in transport.requests[sent:])
        )

    def test_default_session_opens_attach_pin_wallet(self):
        attach = dict(unlocked=True, passphrase_enabled=True, unlocked_by_attach_to_pin=True)
        c, transport = self.make_client(
            extra_responses=[
                make_status(**attach),  # get_session -> ensure_unlocked
                make_session_msg(),
            ],
            status=make_status(**attach),
        )
        sess = client.get_default_session(c)
        self.assertTrue(sess.attach_pin)
        self.assertFalse(any(isinstance(r, messages.DeviceSessionAskPassphrase) for r in transport.requests))

    def test_seedless_session_cannot_send_wallet_commands(self):
        c, transport = self.make_client()
        c.features
        seedless = c.get_session(passphrase=client.PassphraseSetting.NONE)
        sent = len(transport.requests)
        with self.assertRaises(exceptions.OneKeyException):
            seedless.call(messages.GetAddress(address_n=[0], coin_name="Bitcoin"))
        with self.assertRaises(exceptions.OneKeyException):
            seedless.call_raw(messages.GetAddress(address_n=[0], coin_name="Bitcoin"))
        self.assertEqual(sent, len(transport.requests))

    def test_signing_exchange_reserves_the_validated_wallet(self):
        tx_input = messages.TxRequest(
            request_type=messages.RequestType.TXINPUT,
            details=messages.TxRequestDetailsType(request_index=0),
        )
        c, transport, sess = self.open_standard_session([
            make_status(),
            make_session_msg(),
            tx_input,
        ])
        with sess:
            res = sess.call(
                messages.SignTx(coin_name="Bitcoin", inputs_count=1, outputs_count=1),
                expect=messages.TxRequest,
            )
            self.assertEqual(messages.RequestType.TXINPUT, res.request_type)
            self.assertIs(sess, c._workflow.session)
            # Another wallet cannot be opened while the signing exchange is active.
            with self.assertRaises(exceptions.OneKeyException):
                c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
            # A TxAck from a different session is refused without device I/O.
            other = c.get_seedless_session()
            other._firmware_session_id = secrets.token_bytes(32)
            sent = len(transport.requests)
            with self.assertRaises(exceptions.InvalidSessionError):
                other.call(messages.TxAck(tx=messages.TransactionType()))
            self.assertEqual(sent, len(transport.requests))

    def test_tx_ack_after_link_replacement_is_refused(self):
        tx_input = messages.TxRequest(
            request_type=messages.RequestType.TXINPUT,
            details=messages.TxRequestDetailsType(request_index=0),
        )
        c, transport, sess = self.open_standard_session([make_status(), make_session_msg(), tx_input])
        with sess:
            sess.call(messages.SignTx(coin_name="Bitcoin", inputs_count=1, outputs_count=1))
            transport.generation = getattr(transport, "generation", 0) + 1
            with self.assertRaises(exceptions.InvalidSessionError):
                sess.call(messages.TxAck(tx=messages.TransactionType()))

    def test_replaced_link_renegotiates_before_first_request(self):
        c, transport, sess = self.open_standard_session([
            # after reconnect: handshake + protocol info, then status/resume/address
            messages.V2Success(message="handshake"),
            messages.ProtocolInfo(version=1, build_fingerprint="app__pro2", supported_messages=SUPPORTED_V2),
            make_status(),
            make_session_msg(),
            messages.Address(address="bc1qafterreconnect"),
        ])
        transport.generation = getattr(transport, "generation", 0) + 1
        sent = len(transport.requests)
        with sess:
            self.assertEqual("bc1qafterreconnect", self.get_address(sess))
        new_requests = transport.requests[sent:]
        self.assertIsInstance(new_requests[0], messages.V2Ping)
        self.assertIsInstance(new_requests[1], messages.ProtocolInfoRequest)

    def test_host_cancel_does_not_wait_for_request_lock(self):
        import threading

        c, transport, sess = self.open_standard_session()
        holding = threading.Event()
        release = threading.Event()

        def hold_lock():
            with c._lock:
                holding.set()
                release.wait(5)

        worker = threading.Thread(target=hold_lock)
        worker.start()
        try:
            self.assertTrue(holding.wait(5))
            canceller = threading.Thread(target=c.cancel)
            canceller.start()
            canceller.join(2)
            self.assertFalse(canceller.is_alive(), "Cancel blocked on the request lock")
            self.assertIsInstance(transport.requests[-1], messages.Cancel)
        finally:
            release.set()
            worker.join(5)

    def start_signing(self, extra_responses=()):
        tx_input = messages.TxRequest(
            request_type=messages.RequestType.TXINPUT,
            details=messages.TxRequestDetailsType(request_index=0),
        )
        c, transport, sess = self.open_standard_session(
            [make_status(), make_session_msg(), tx_input, *extra_responses]
        )
        sess.call(
            messages.SignTx(coin_name="Bitcoin", inputs_count=1, outputs_count=1),
            expect=messages.TxRequest,
        )
        self.assertIs(sess, c._workflow.session)
        return c, transport, sess

    def test_same_session_top_level_request_waits_for_signing(self):
        c, transport, sess = self.start_signing()
        sent = len(transport.requests)
        with self.assertRaises(exceptions.OneKeyException):
            self.get_address(sess)
        # Refused before any device I/O, and the signing exchange stays reserved.
        self.assertEqual(sent, len(transport.requests))
        self.assertIs(sess, c._workflow.session)

    def test_reservation_from_a_replaced_link_does_not_block_new_sessions(self):
        c, transport, sess = self.start_signing([
            messages.V2Success(message="handshake"),
            messages.ProtocolInfo(version=1, build_fingerprint="app__pro2", supported_messages=SUPPORTED_V2),
            make_status(),
            make_session_msg(),
        ])
        transport.generation = getattr(transport, "generation", 0) + 1
        reopened = c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
        self.assertIsNone(c._workflow.session)
        self.assertIsNot(sess, reopened)

    def test_host_side_signing_error_cancels_and_releases_the_wallet(self):
        prev_hash = secrets.token_bytes(32)
        c, transport, sess = self.open_standard_session([
            make_status(),
            make_session_msg(),
            messages.TxRequest(
                request_type=messages.RequestType.TXMETA,
                details=messages.TxRequestDetailsType(tx_hash=prev_hash),
            ),
            messages.V2Failure(code=5, subcode=1, message="Cancelled"),
        ])
        tx_input = messages.TxInputType(
            address_n=[0x80000054, 0x80000000, 0x80000000, 0, 0],
            prev_hash=prev_hash,
            prev_index=0,
            amount=1000,
            script_type=messages.InputScriptType.SPENDWITNESS,
        )
        tx_output = messages.TxOutputType(
            address_n=[0x80000054, 0x80000000, 0x80000000, 1, 0],
            amount=900,
            script_type=messages.OutputScriptType.PAYTOWITNESS,
        )
        with sess:
            with self.assertRaises(ValueError):
                btc.sign_tx(sess, "Bitcoin", [tx_input], [tx_output], prev_txes={})
            self.assertIsInstance(transport.requests[-1], messages.Cancel)
            self.assertIsNone(c._workflow.session)
            # Cancel's reply was read, so the link stays open and in sync.
            self.assertFalse(transport.closed)
        self.assertEqual([], transport.responses)

    def test_cancel_releases_only_the_exchange_it_interrupted(self):
        c, transport, sess = self.start_signing()
        newer = object()
        write = transport.write_message

        def write_and_start_newer(wire_type, payload):
            seq = write(wire_type, payload)
            # The request thread finishes the cancelled exchange and starts another.
            c._workflow.token = newer
            return seq

        transport.write_message = write_and_start_newer
        c.cancel()
        self.assertIsInstance(transport.requests[-1], messages.Cancel)
        self.assertIs(newer, c._workflow.token)
        self.assertIs(sess, c._workflow.session)

    def test_seedless_session_may_verify_messages(self):
        c, transport = self.make_client([messages.Success(message="Message verified")])
        c.features
        seedless = c.get_session(passphrase=client.PassphraseSetting.NONE)
        resp = btc.verify_message(
            seedless, "Bitcoin", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2", b"\x00" * 65, "hello"
        )
        self.assertTrue(resp)
        self.assertIsInstance(transport.requests[-1], messages.VerifyMessage)

    def test_log_tag_never_contains_the_firmware_session_id(self):
        session = client.Session(mock.Mock(), TEST_SESSION_ID)
        tag = session._log_short_id()
        self.assertNotIn(TEST_SESSION_ID.hex()[:6], tag)
        self.assertNotIn(repr(TEST_SESSION_ID)[:8], tag)


class TestReviewSecurityRegressions(unittest.TestCase):
    def test_from_json_rejects_fractional_satoshis(self):
        import json

        vout = json.loads('{"value": 0.00000003, "scriptPubKey": {"hex": "00"}}')
        tx = btc.from_json({"version": 2, "vin": [], "vout": [vout]})
        self.assertEqual(3, tx.bin_outputs[0].amount)
        with self.assertRaises(ValueError):
            btc.from_json({
                "version": 2,
                "vin": [],
                "vout": [{"value": "0.000000035", "scriptPubKey": {"hex": "00"}}],
            })

    def test_udp_is_not_auto_discovered_and_requires_loopback_peer(self):
        self.assertEqual([], list(UdpTransport.enumerate()))
        udp = UdpTransport("localhost:21324")
        with mock.patch(
            "onekeylib.transport.udp.socket.getaddrinfo",
            return_value=[(2, 2, 17, "", ("203.0.113.5", 21324))],
        ):
            with self.assertRaises(TransportException):
                udp._open()
        self.assertIsNone(udp.socket)
        ok = UdpTransport("localhost:21324")
        ok._open()
        try:
            self.assertTrue(ok._is_loopback(ok.socket.getpeername()[0]))
        finally:
            ok._close()

    def test_udp_never_resolves_a_non_loopback_host(self):
        for host in ("emulator.example", "203.0.113.5"):
            with self.subTest(host=host):
                udp = UdpTransport(f"{host}:21324")
                with mock.patch("onekeylib.transport.udp.socket.getaddrinfo") as resolve:
                    with self.assertRaises(TransportException):
                        udp._open()
                resolve.assert_not_called()
                self.assertIsNone(udp.socket)

    def test_udp_localhost_uses_ipv4_loopback(self):
        udp = UdpTransport("localhost:21324")
        udp._open()
        try:
            self.assertEqual("127.0.0.1", udp.socket.getpeername()[0])
        finally:
            udp._close()

    def test_trezor_vendor_requires_onekey_fields(self):
        base = dict(vendor="trezor.io", major_version=4, minor_version=0, patch_version=0)
        self.assertFalse(models.is_onekey_features(messages.Features(**base)))
        self.assertTrue(models.is_onekey_features(messages.Features(**base, onekey_device_type=5)))
        self.assertTrue(models.is_onekey_features(
            messages.Features(vendor="onekey.so", major_version=4, minor_version=0, patch_version=0)
        ))

    def test_trezor_device_is_rejected_by_model_check(self):
        c = mock.Mock(spec=client.OneKeyClient)
        c._model = None
        c.features = messages.Features(
            vendor="trezor.io", major_version=2, minor_version=8, patch_version=0, model="T"
        )
        with self.assertRaises(exceptions.OneKeyException):
            client.OneKeyClient.model.fget(c)

    def test_exception_strings_omit_payloads_and_session_ids(self):
        # Redaction markers are generated at runtime; they are not real credentials.
        marker = secrets.token_hex(16)
        err = exceptions.UnexpectedMessageError(
            messages.Success, messages.PassphraseAck(passphrase=marker)
        )
        self.assertNotIn(marker, str(err))
        self.assertIn("PassphraseAck", str(err))
        sid = secrets.token_bytes(32)
        self.assertNotIn(sid.hex(), str(exceptions.InvalidSessionError(sid)))
        self.assertNotIn(repr(sid), str(exceptions.InvalidSessionError(sid)))


class TestDeviceIdentityAndCancelRegressions(unittest.TestCase):
    # Borrow the fixtures without re-running the inherited tests.
    make_client = TestProtocolV2.make_client
    open_standard_session = TestProtocolV2ReviewRegressions.open_standard_session

    def test_cancel_on_an_open_link_leaves_the_open_count_alone(self):
        c, transport, sess = self.open_standard_session()
        # A request thread holds the link open; Cancel comes from another thread.
        transport.closed = False
        transport._opened = 1
        with mock.patch.object(
            FakeProtoLinkTransport, "__enter__", side_effect=AssertionError("entered transport")
        ):
            c.cancel()
        self.assertEqual(1, transport._opened)
        self.assertFalse(transport.closed)
        self.assertIsInstance(transport.requests[-1], messages.Cancel)

    def test_older_touch_and_pro_compat_fields_identify_onekey(self):
        base = dict(vendor="trezor.io", major_version=4, minor_version=0, patch_version=0)
        for extra in (
            {"onekey_serial": "TC01WBD2022"},
            {"onekey_version": "4.3.0"},
            {"onekey_firmware_version": "4.10.0"},
        ):
            with self.subTest(**extra):
                self.assertTrue(models.is_onekey_features(messages.Features(**base, **extra)))
        # The 5xx fields decode from the wire.
        wire_type, payload = DEFAULT_MAPPING.encode(
            messages.Features(**base, onekey_version="4.3.0", onekey_serial="TC01WBD2022")
        )
        decoded = DEFAULT_MAPPING.decode(wire_type, payload)
        self.assertEqual("4.3.0", decoded.onekey_version)
        self.assertEqual("TC01WBD2022", decoded.onekey_serial)


class TestHostWalletControlApi(unittest.TestCase):
    """Public calls a host such as Electrum uses to choose and check a wallet."""

    make_client = TestProtocolV2.make_client

    def info(self, bt_name=None):
        return messages.DeviceInfo(
            protocol_version=1,
            hw=messages.DeviceHardwareInfo(device_type=7, serial_no="P2D34J0018B"),
            coprocessor=None if bt_name is None else messages.DeviceCoprocessorInfo(bt_adv_name=bt_name),
        )

    def test_device_status_and_ble_name(self):
        c, transport = self.make_client(extra_responses=[
            make_status(attach_to_pin_enabled=True),
        ])
        transport.responses[2] = self.info("Pro 2 36B1")
        self.assertEqual("Pro 2 36B1", c.features and c.ble_name)
        info_get = next(r for r in transport.requests if isinstance(r, messages.DeviceInfoGet))
        self.assertTrue(info_get.targets.coprocessor)
        self.assertTrue(c.device_status().attach_to_pin_enabled)
        self.assertIsInstance(transport.requests[-1], messages.DeviceStatusGet)

    def test_ask_main_pin_returns_the_new_state(self):
        c, transport = self.make_client(extra_responses=[
            messages.V2Success(),
            self.info(),
            make_status(unlocked=True, unlocked_by_attach_to_pin=False),
        ])
        c.features
        status = c.ask_pin(messages.OneKeyPinType.MAIN)
        pins = [r for r in transport.requests if isinstance(r, messages.DeviceSessionAskPin)]
        self.assertEqual([int(messages.OneKeyPinType.MAIN)], [p.type for p in pins])
        self.assertTrue(status.unlocked)
        self.assertFalse(status.unlocked_by_attach_to_pin)

    def test_current_session_exposes_wallet_identity_without_prompts(self):
        c, transport = self.make_client(extra_responses=[
            make_status(unlocked=True, passphrase_enabled=True, unlocked_by_attach_to_pin=True),
            make_session_msg(btc_test_address="1HiddenWalletIdentity"),
        ])
        sess = c.get_current_session()
        self.assertEqual("1HiddenWalletIdentity", sess.btc_test_address)
        self.assertTrue(sess.attach_pin)
        self.assertFalse(any(isinstance(r, (messages.DeviceSessionAskPin, messages.DeviceSessionAskPassphrase))
                             for r in transport.requests))
        get = [r for r in transport.requests if isinstance(r, messages.DeviceSessionGet)]
        self.assertEqual(1, len(get))
        self.assertIsNone(get[0].session_id)
        self.assertIsNone(get[0].btc_test_address)

    def test_current_session_refuses_a_locked_device(self):
        c, transport = self.make_client(extra_responses=[make_status(unlocked=False)])
        with self.assertRaises(exceptions.DeviceLockedError):
            c.get_current_session()
        self.assertFalse(any(isinstance(r, messages.DeviceSessionGet) for r in transport.requests))

    def test_lock_ends_every_wallet_session(self):
        c, transport = self.make_client(extra_responses=[
            make_status(), make_session_msg(),
            messages.V2Success(),
            self.info(),
            make_status(unlocked=False),
        ])
        sess = c.get_session(passphrase=client.PassphraseSetting.STANDARD_WALLET)
        c.lock()
        self.assertIsInstance(
            next(r for r in transport.requests if isinstance(r, messages.LockDevice)), messages.LockDevice
        )
        self.assertTrue(sess.is_invalid)
        self.assertFalse(c.features.unlocked)
        # A retired session never resumes, even after the device is unlocked again.
        with self.assertRaises(exceptions.InvalidSessionError):
            sess.call(messages.GetAddress(address_n=[0], coin_name="Bitcoin"))


class TestHostCancelCheck(unittest.TestCase):
    make_client = TestProtocolV2.make_client

    def cancelled_client(self):
        from onekeylib.transport.protolink import ReadCancelled

        c, transport = self.make_client()
        c.features

        def read(*, timeout=120.0, cancelled=None, expected_ack_seq=None):
            if cancelled is not None and cancelled():
                raise ReadCancelled("Cancelled by host")
            raise AssertionError("read without a host cancel")

        transport.read_message = read
        c.cancel_check = lambda: True
        return c, transport

    def test_cancel_during_a_prompt_sends_cancel_and_closes_the_link(self):
        c, transport = self.cancelled_client()
        with self.assertRaises(exceptions.Cancelled):
            c.ask_pin()
        self.assertIsInstance(transport.requests[-2], messages.DeviceSessionAskPin)
        self.assertIsInstance(transport.requests[-1], messages.Cancel)
        self.assertTrue(transport.closed)

    def test_cancel_during_a_status_read_closes_without_cancel(self):
        c, transport = self.cancelled_client()
        with self.assertRaises(exceptions.Cancelled):
            c.device_status()
        self.assertIsInstance(transport.requests[-1], messages.DeviceStatusGet)
        self.assertTrue(transport.closed)


class TestMalformedReplies(unittest.TestCase):
    make_client = TestProtocolV2.make_client

    def test_a_reply_that_does_not_decode_is_a_protocol_error(self):
        for wire_type, body in ((60603, b"\x08\x80"), (60603, b"\x0a\x02\xff\xfe"), (59999, b"")):
            with self.subTest(wire_type=wire_type, body=body):
                c, transport = self.make_client()
                c.features
                transport.read_message = lambda **_kwargs: (wire_type, body)  # noqa: B023
                with self.assertRaises(exceptions.ProtocolError):
                    c.device_status()


class TestHostCancelAtButtonRequest(unittest.TestCase):
    make_client = TestProtocolV2.make_client

    def test_cancel_raised_by_the_button_callback_sends_cancel_not_button_ack(self):
        c, transport = self.make_client(extra_responses=[messages.ButtonRequest()])
        c.features
        cancelled = []
        c.app.button_callback = lambda _request: cancelled.append(True)
        c.cancel_check = lambda: bool(cancelled)
        with self.assertRaises(exceptions.Cancelled):
            c.ask_pin()
        self.assertIsInstance(transport.requests[-1], messages.Cancel)
        self.assertFalse(any(isinstance(r, messages.ButtonAck) for r in transport.requests))
        self.assertTrue(transport.closed)


class TestReviewFollowups(unittest.TestCase):
    """Raw sends, cancellation and cache handling raised in PR review."""

    make_client = TestProtocolV2.make_client
    open_standard_session = TestProtocolV2ReviewRegressions.open_standard_session
    start_signing = TestProtocolV2ReviewRegressions.start_signing

    def get_address_msg(self):
        return messages.GetAddress(
            address_n=[0x80000054, 0x80000000, 0x80000000, 0, 0],
            coin_name="Bitcoin",
            script_type=messages.InputScriptType.SPENDWITNESS,
        )

    def cancel_on(self, c, transport, request_type):
        """Raise a host cancel while waiting for the reply to `request_type`."""
        from onekeylib.transport.protolink import ReadCancelled

        read = transport.read_message

        def read_or_cancel(*, timeout=120.0, cancelled=None, expected_ack_seq=None):
            if isinstance(transport.requests[-1], request_type) and cancelled is not None and cancelled():
                raise ReadCancelled("Cancelled by host")
            return read(timeout=timeout, cancelled=cancelled, expected_ack_seq=expected_ack_seq)

        transport.read_message = read_or_cancel
        c.cancel_check = lambda: True

    def test_raw_call_verifies_the_wallet_before_sending(self):
        c, transport, sess = self.open_standard_session([
            make_status(),
            make_session_msg(btc_test_address="1AnotherWalletIsActive"),
        ])
        with sess:
            with self.assertRaises(exceptions.InvalidSessionError):
                sess.call_raw(self.get_address_msg())
        self.assertFalse(any(isinstance(r, messages.GetAddress) for r in transport.requests))
        self.assertTrue(sess.is_invalid)

    def test_raw_call_resumes_the_wallet_then_sends(self):
        c, transport, sess = self.open_standard_session([
            make_status(),
            make_session_msg(),
            messages.Address(address="bc1qexample"),
        ])
        with sess:
            resp = sess.call_raw(self.get_address_msg())
        self.assertEqual("bc1qexample", resp.address)
        resume = transport.requests[-2]
        self.assertIsInstance(resume, messages.DeviceSessionGet)
        self.assertEqual(TEST_SESSION_ID, resume.session_id)
        self.assertIsInstance(transport.requests[-1], messages.GetAddress)

    def test_raw_write_refuses_a_retired_session(self):
        c, transport, sess = self.open_standard_session()
        c._retire_session(sess)
        sent = len(transport.requests)
        with sess:
            with self.assertRaises(exceptions.InvalidSessionError):
                sess.write(self.get_address_msg())
        self.assertEqual(sent, len(transport.requests))

    def test_host_cancel_during_raw_call_sends_cancel(self):
        c, transport, sess = self.open_standard_session([make_status(), make_session_msg()])
        self.cancel_on(c, transport, messages.GetAddress)
        with sess:
            with self.assertRaises(exceptions.Cancelled):
                sess.call_raw(self.get_address_msg())
        self.assertIsInstance(transport.requests[-2], messages.GetAddress)
        self.assertIsInstance(transport.requests[-1], messages.Cancel)
        self.assertTrue(transport.closed)

    def test_host_cancel_during_raw_read_sends_cancel(self):
        c, transport, sess = self.open_standard_session([make_status(), make_session_msg()])
        with sess:
            sess.write(self.get_address_msg())
            self.cancel_on(c, transport, messages.GetAddress)
            with self.assertRaises(exceptions.Cancelled):
                sess.read()
        self.assertIsInstance(transport.requests[-1], messages.Cancel)
        self.assertTrue(transport.closed)

    def test_refused_sign_tx_keeps_the_running_exchange(self):
        c, transport, sess = self.start_signing()
        running = c.workflow_token()
        tx_input = messages.TxInputType(
            address_n=[0x80000054, 0x80000000, 0x80000000, 0, 0],
            prev_hash=secrets.token_bytes(32),
            prev_index=0,
            amount=1000,
            script_type=messages.InputScriptType.SPENDWITNESS,
        )
        tx_output = messages.TxOutputType(
            address_n=[0x80000054, 0x80000000, 0x80000000, 1, 0],
            amount=900,
            script_type=messages.OutputScriptType.PAYTOWITNESS,
        )
        sent = len(transport.requests)
        with sess:
            with self.assertRaises(exceptions.OneKeyException):
                btc.sign_tx(sess, "Bitcoin", [tx_input], [tx_output], prev_txes={})
        self.assertEqual(sent, len(transport.requests))
        self.assertIs(sess, c._workflow.session)
        self.assertIs(running, c.workflow_token())

    def test_session_cancel_releases_the_exchange(self):
        c, transport, sess = self.start_signing()
        sess.cancel()
        self.assertIsInstance(transport.requests[-1], messages.Cancel)
        self.assertIsNone(c._workflow.session)

    def test_lock_leaves_no_unlocked_state_when_its_refresh_is_cancelled(self):
        c, transport, sess = self.open_standard_session([messages.V2Success()])
        self.assertTrue(c.features.unlocked)
        self.cancel_on(c, transport, messages.DeviceInfoGet)
        with self.assertRaises(exceptions.Cancelled):
            c.lock()
        self.assertTrue(sess.is_invalid)
        self.assertIsNone(c._features)
        self.assertIsNone(c._device_status)

    def test_host_cancel_during_verify_message_sends_cancel(self):
        c, transport = self.make_client()
        c.features
        self.cancel_on(c, transport, messages.VerifyMessage)
        seedless = c.get_session(passphrase=client.PassphraseSetting.NONE)
        with self.assertRaises(exceptions.Cancelled):
            btc.verify_message(
                seedless, "Bitcoin", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2", b"\x00" * 65, "hello"
            )
        self.assertIsInstance(transport.requests[-2], messages.VerifyMessage)
        self.assertIsInstance(transport.requests[-1], messages.Cancel)


class TestBleNameFirstAccess(unittest.TestCase):
    make_client = TestProtocolV2.make_client
    info = TestHostWalletControlApi.info

    def test_ble_name_reads_device_information_on_first_access(self):
        c, transport = self.make_client()
        transport.responses[2] = self.info("Neo 36B1")
        self.assertIsNone(c._device_info)
        self.assertEqual("Neo 36B1", c.ble_name)


class TestReviewHardeningFixes(unittest.TestCase):
    make_client = TestProtocolV2.make_client
    open_standard_session = TestProtocolV2ReviewRegressions.open_standard_session
    start_signing = TestProtocolV2ReviewRegressions.start_signing

    def test_management_helpers_blocked_during_active_workflow(self):
        c, transport, sess = self.start_signing()
        sent = len(transport.requests)
        for name, action in (
            ("ping", lambda: c.ping("hello")),
            ("refresh_features", c.refresh_features),
            ("ensure_unlocked", c.ensure_unlocked),
        ):
            with self.subTest(helper=name):
                with self.assertRaises(exceptions.OneKeyException):
                    action()
        # Clearing _device_info forces ble_name to call refresh_features(), which must also be blocked.
        c._device_info = None
        with self.assertRaises(exceptions.OneKeyException):
            _ = c.ble_name
        self.assertEqual(sent, len(transport.requests))
        self.assertIs(sess, c._workflow.session)

    def test_v2_client_version_uses_main_mcu_firmware_version(self):
        c, transport = self.make_client()
        transport.responses[2] = messages.DeviceInfo(
            protocol_version=1,
            hw=messages.DeviceHardwareInfo(device_type=7, serial_no="P2D34J0018B"),
            main_mcu=messages.DeviceMainMcuInfo(
                application=messages.DeviceFirmwareImageInfo(version="5.2.1")
            ),
        )
        self.assertEqual((5, 2, 1), c.version)
        info_get = next(r for r in transport.requests if isinstance(r, messages.DeviceInfoGet))
        self.assertTrue(info_get.targets.main_mcu)
        self.assertTrue(info_get.types.version)

    def test_v2_client_version_falls_back_when_main_mcu_omitted(self):
        c, _transport = self.make_client()
        self.assertEqual((1, 0, 0), c.version)

    def test_cancel_handles_concurrent_transport_close_cleanly(self):
        c, transport, sess = self.start_signing()
        original_write = transport.write_message

        def close_before_write(wire_type, payload):
            transport.close()
            raise TransportClosed("OneKey USB transport is not open")

        transport.open()
        transport.write_message = close_before_write
        try:
            self.assertTrue(transport.is_open())
            c.cancel()
        finally:
            transport.write_message = original_write
        self.assertFalse(transport.is_open())
        self.assertIsNone(c._workflow.session)

    def test_cancel_propagates_usb_write_failure_even_when_link_closes(self):
        c, transport, sess = self.start_signing()
        original_write = transport.write_message

        def write_timeout_and_close(wire_type, payload):
            transport.close()
            raise TransportException("OneKey USB write failed: timeout")

        transport.open()
        transport.write_message = write_timeout_and_close
        try:
            self.assertTrue(transport.is_open())
            with self.assertRaisesRegex(TransportException, "write failed"):
                c.cancel()
        finally:
            transport.write_message = original_write
        self.assertFalse(transport.is_open())

    def test_sign_tx_rejects_out_of_range_signature_index(self):
        tx_input = messages.TxInputType(
            address_n=[0x80000054, 0x80000000, 0x80000000, 0, 0],
            prev_hash=b"\x11" * 32,
            prev_index=0,
            amount=100_000,
            script_type=messages.InputScriptType.SPENDWITNESS,
        )
        tx_output = messages.TxOutputType(
            address="bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
            amount=90_000,
            script_type=messages.OutputScriptType.PAYTOADDRESS,
        )
        for bad_idx in (-1, 1):
            with self.subTest(signature_index=bad_idx):
                c, _transport, sess = self.open_standard_session()
                bad_reply = messages.TxRequest(
                    request_type=messages.RequestType.TXFINISHED,
                    serialized=messages.TxRequestSerializedType(
                        signature_index=bad_idx,
                        signature=b"\x30\x06\x02\x01\x01\x02\x01\x01",
                    ),
                )
                sess.call = lambda *_args, _reply=bad_reply, **_kwargs: _reply
                with self.assertRaisesRegex(ValueError, "out of range"):
                    btc.sign_tx(sess, "Bitcoin", [tx_input], [tx_output], prev_txes={})

