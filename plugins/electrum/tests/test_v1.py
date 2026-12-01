"""Protocol V1 (Classic, Classic 1S, Mini, Pure, Touch, Pro) through a synthetic USB peer."""
import concurrent.futures
import secrets
import unittest

from onekey import codec
from onekey.ipc import Helper, HelperError
from onekey.link import LinkError, LinkV1


ACCOUNT = [0x80000000 + 84, 0x80000000, 0x80000000]
SERIAL = "CL" + "0" * 14


def call(helper, op, params, on_ui=None):
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(helper.call, op, params, on_ui=on_ui).result(timeout=5)


class ScriptedV1:
    """A V1 device: lazy PIN and passphrase prompts, sessions keyed by Initialize."""

    def __init__(self, *, vendor="onekey.so", device_type=0, serial=SERIAL, locked=True,
                 passphrase=False, attach_capable=False):
        self.vendor = vendor
        self.device_type = device_type
        self.serial = serial
        self.device_id = secrets.token_hex(12)
        self.locked = locked
        self.passphrase_enabled = passphrase
        self.attach_capable = attach_capable
        self.unlocked_attach = False
        self.sessions = {}
        self.session = None
        self.pending = None
        self.requests = []
        # What the user types on the device for the next passphrase prompt.
        self.device_passphrase = "hidden-A"

    def features(self, with_session=False):
        body = codec.enc_str(1, self.vendor) + codec.enc_uint(2, 2) + codec.enc_uint(3, 0) + codec.enc_uint(4, 0)
        body += codec.enc_str(6, self.device_id) + codec.enc_bool(8, self.passphrase_enabled)
        body += codec.enc_bool(12, True) + codec.enc_bool(16, not self.locked)
        if self.attach_capable:
            body += codec.enc_uint(30, codec.V1_CAPABILITY_ATTACH_TO_PIN)
        if with_session and self.session is not None:
            body += codec.enc_bytes(35, self.session)
        body += codec.enc_str(501, "K1234")
        if self.device_type is not None:
            body += codec.enc_uint(600, self.device_type)
        if self.serial:
            body += codec.enc_str(612, self.serial)
        body += codec.enc_bool(626, self.unlocked_attach)
        return codec.V1_FEATURES, body

    def wallet(self):
        return self.sessions.get(self.session)

    def handle(self, kind, payload):
        self.requests.append(kind)
        if kind == codec.V1_GET_FEATURES:
            return self.features()
        if kind == codec.V1_INITIALIZE:
            wanted = codec._last(codec.decode_fields(payload), 1, 2)
            if wanted is None or wanted not in self.sessions or self.locked:
                wanted = secrets.token_bytes(32)
                self.sessions[wanted] = None
            self.session = wanted
            return self.features(with_session=True)
        if kind == codec.LOCK_DEVICE:
            self.locked, self.unlocked_attach = True, False
            self.sessions = {}
            return codec.V1_SUCCESS, b""
        if kind == codec.V1_PIN_INPUT_ON_DEVICE:
            self.locked = False
            return self.continue_pending()
        if kind == codec.V1_PASSPHRASE_ACK:
            fields = codec.decode_fields(payload)
            on_device = codec.opt_bool(fields, 3)
            self.sessions[self.session] = self.device_passphrase if on_device else (codec.opt_str(fields, 1) or "")
            return self.continue_pending()
        if kind in (codec.GET_ADDRESS, codec.GET_PUBLIC_KEY, codec.V1_GET_PASSPHRASE_STATE):
            self.pending = (kind, payload)
            return self.continue_pending()
        return codec.V1_FAILURE, codec.enc_uint(1, 1)

    def continue_pending(self):
        kind, _payload = self.pending
        if self.locked:
            return codec.V1_PIN_MATRIX_REQUEST, codec.enc_uint(1, 1)
        if self.wallet() is None:
            if self.passphrase_enabled and not self.unlocked_attach:
                return codec.V1_PASSPHRASE_REQUEST, b""
            self.sessions[self.session] = ""
        self.pending = None
        state = "tb1-state-" + (self.wallet() or "standard")
        if kind == codec.GET_ADDRESS:
            return codec.ADDRESS, codec.encode_address(state)
        if kind == codec.V1_GET_PASSPHRASE_STATE:
            return codec.V1_PASSPHRASE_STATE, (codec.enc_str(1, state) + codec.enc_bytes(2, self.session)
                                               + codec.enc_bool(3, self.unlocked_attach))
        return codec.PUBLIC_KEY, codec.encode_public_key("zpub-" + (self.wallet() or "standard"), 0x01020304)


def v1_pipe(device):
    incoming = bytearray()
    pending = bytearray()

    def write(report):
        assert len(report) == 64 and report[:1] == b"?"
        pending.extend(report[1:])  # "##" + type(2) + length(4) + payload, then data
        length = int.from_bytes(pending[4:8], "big")
        if len(pending) - 8 < length:
            return
        kind = int.from_bytes(pending[2:4], "big")
        payload = bytes(pending[8:8 + length])
        pending.clear()
        reply = device.handle(kind, payload)
        if reply is not None:
            for chunk in LinkV1._reports(*reply):
                incoming.extend(chunk)

    def read(_size, _timeout):
        if not incoming:
            return b""
        chunk = bytes(incoming[:64])
        del incoming[:64]
        return chunk

    return LinkV1(read, write)


def helper_for(device):
    helper = Helper(ports={"usb1": v1_pipe(device)})
    call(helper, "search", {})
    device.requests.clear()
    return helper


class TestV1Framing(unittest.TestCase):
    def test_reports_split_long_messages_into_64_byte_reports(self):
        payload = bytes(range(256)) * 2
        reports = LinkV1._reports(codec.GET_PUBLIC_KEY, payload)
        self.assertTrue(all(len(report) == 64 and report[:1] == b"?" for report in reports))
        self.assertEqual(b"?##", reports[0][:3])
        self.assertEqual(codec.GET_PUBLIC_KEY, int.from_bytes(reports[0][3:5], "big"))
        self.assertEqual(len(payload), int.from_bytes(reports[0][5:9], "big"))
        joined = reports[0][9:] + b"".join(report[1:] for report in reports[1:])
        self.assertEqual(payload, joined[:len(payload)])

    def test_bad_report_is_a_protocol_error(self):
        link = LinkV1(lambda _size, _timeout: b"x" * 64, lambda _data: None)
        import time
        with self.assertRaises(LinkError) as raised:
            link.exchange(codec.V1_GET_FEATURES, b"", deadline=time.monotonic() + 1, cancelled=None)
        self.assertEqual("PROTOCOL", raised.exception.code)


class TestV1Identity(unittest.TestCase):
    def test_features_map_model_serial_and_bluetooth_name(self):
        device = ScriptedV1(device_type=5, serial="PR" + "1" * 14)
        helper = helper_for(device)
        state = call(helper, "state", {"connectId": "usb1"})
        self.assertEqual("pro", state["model"])
        self.assertEqual(device.serial, state["serialNo"])
        self.assertEqual("K1234", state["bleName"])

    def test_model_falls_back_to_the_serial_prefix(self):
        for prefix, model in (("MI", "mini"), ("TC", "touch"), ("CL", "classic"), ("CP", "pure")):
            with self.subTest(prefix=prefix):
                device = ScriptedV1(device_type=None, serial=prefix + "2" * 14)
                state = call(helper_for(device), "state", {"connectId": "usb1"})
                self.assertEqual(model, state["model"])

    def test_trezor_in_the_same_usb_ids_is_unsupported(self):
        device = ScriptedV1(vendor="trezor.io", device_type=None, serial=None)
        helper = Helper(ports={"usb1": v1_pipe(device)})
        self.assertEqual([], call(helper, "search", {}))

    def test_onekey_in_trezor_compatible_mode_is_supported(self):
        device = ScriptedV1(vendor="trezor.io", device_type=None)
        found = call(Helper(ports={"usb1": v1_pipe(device)}), "search", {})
        self.assertEqual("classic", found[0]["model"])


class TestV1Wallets(unittest.TestCase):
    def test_locked_device_takes_the_pin_on_the_device_never_on_the_host(self):
        device = ScriptedV1(locked=True)
        helper = helper_for(device)
        events = []
        binding = call(helper, "open", {"connectId": "usb1", "mode": "current"}, on_ui=events.append)
        self.assertEqual("standard", binding["walletType"])
        self.assertIn(codec.V1_PIN_INPUT_ON_DEVICE, device.requests)
        self.assertNotIn(19, device.requests)  # PinMatrixAck: no host PIN entry
        self.assertIn("pin", events)

    def test_standard_wallet_answers_the_passphrase_prompt_with_the_empty_passphrase(self):
        device = ScriptedV1(locked=False, passphrase=True)
        helper = helper_for(device)
        binding = call(helper, "open", {"connectId": "usb1", "mode": "standard"})
        self.assertEqual({"walletType": "standard", "passphraseState": None},
                         {k: binding[k] for k in ("walletType", "passphraseState")})
        result = call(helper, "xpub", {"connectId": "usb1", "binding": binding, "coin": "Bitcoin",
                                       "path": ACCOUNT, "scriptType": "SPENDWITNESS"})
        self.assertEqual("zpub-standard", result["xpub"])

    def test_hidden_wallet_uses_on_device_passphrase_and_resumes_its_session(self):
        device = ScriptedV1(locked=False, passphrase=True)
        helper = helper_for(device)
        events = []
        binding = call(helper, "open", {"connectId": "usb1", "mode": "select-hidden"}, on_ui=events.append)
        self.assertEqual("hidden", binding["walletType"])
        self.assertEqual("tb1-state-hidden-A", binding["passphraseState"])
        self.assertIn("passphrase", events)
        device.device_passphrase = "would-open-another-wallet"
        result = call(helper, "xpub", {"connectId": "usb1", "binding": binding, "coin": "Bitcoin",
                                       "path": ACCOUNT, "scriptType": "SPENDWITNESS"})
        # The cached session still holds the first passphrase: no new prompt opened B.
        self.assertEqual("zpub-hidden-A", result["xpub"])

    def test_wrong_passphrase_after_a_lost_session_is_refused(self):
        device = ScriptedV1(locked=False, passphrase=True)
        helper = helper_for(device)
        binding = call(helper, "open", {"connectId": "usb1", "mode": "select-hidden"})
        device.sessions = {}  # replug or lock dropped the session
        device.device_passphrase = "another"
        with self.assertRaisesRegex(HelperError, "PASSPHRASE_MISMATCH"):
            call(helper, "xpub", {"connectId": "usb1", "binding": binding, "coin": "Bitcoin",
                                  "path": ACCOUNT, "scriptType": "SPENDWITNESS"})

    def test_hidden_wallet_needs_passphrase_protection(self):
        device = ScriptedV1(locked=False, passphrase=False)
        with self.assertRaisesRegex(HelperError, "PASSPHRASE_DISABLED"):
            call(helper_for(device), "open", {"connectId": "usb1", "mode": "select-hidden"})

    def test_attach_pin_unlock_opens_its_hidden_wallet_and_standard_relocks(self):
        device = ScriptedV1(locked=False, passphrase=True, attach_capable=True, device_type=5,
                            serial="PR" + "3" * 14)
        device.unlocked_attach = True
        device.device_passphrase = "attached"
        helper = helper_for(device)
        # The attached passphrase is bound to the PIN; the device sends no prompt.
        device.sessions = {}
        binding = call(helper, "open", {"connectId": "usb1", "mode": "current"})
        self.assertEqual("hidden", binding["walletType"])
        self.assertIn(codec.V1_GET_PASSPHRASE_STATE, device.requests)
        standard = call(helper, "open", {"connectId": "usb1", "mode": "standard"})
        self.assertEqual("standard", standard["walletType"])
        self.assertIn(codec.LOCK_DEVICE, device.requests)


if __name__ == "__main__":
    unittest.main()
