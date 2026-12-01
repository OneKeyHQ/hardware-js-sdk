"""Byte pipe for proto_link. USB and tests both supply read/write."""

import time

from .codec import (BUTTON_ACK, BUTTON_REQUEST, CANCEL, DEVICE_SESSION_ASK_PASSPHRASE,
                    DEVICE_SESSION_ASK_PIN, GET_ADDRESS, GET_PUBLIC_KEY, SIGN_MESSAGE, SIGN_TX,
                    TX_ACK, TX_REQUEST, V1_GET_PASSPHRASE_STATE, V1_PASSPHRASE_ACK,
                    V1_PIN_INPUT_ON_DEVICE)
from .frame import PACKET_TYPE_ACK, RX_BUFFER_SIZE, SeqCounter, decode, encode_message, pop_frame, split_message


class LinkError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


class Link:
    def __init__(self, read, write, close=None):
        self._read = read
        self._write = write
        self._close = close or (lambda: None)
        self._seq = SeqCounter()
        self._buffer = bytearray()
        self._closed = False
        self._pending = False
        self._last_response_seq = None
        self.handshaked = False
        self.eventless = False

    def exchange(self, msg_type, payload, *, deadline, cancelled):
        if self._closed:
            raise LinkError("STALE")
        try:
            self._check(deadline, cancelled)
            self._pending = msg_type in (DEVICE_SESSION_ASK_PIN, DEVICE_SESSION_ASK_PASSPHRASE,
                                         GET_PUBLIC_KEY, GET_ADDRESS, SIGN_MESSAGE, SIGN_TX, TX_ACK, BUTTON_ACK)
            request_seq = self._seq.next()
            self._write(encode_message(msg_type, payload, seq=request_seq))
            return self._receive(deadline, cancelled, request_seq)
        except LinkError as error:
            if self._pending and error.code in ("CANCELLED", "TIMEOUT", "PROTOCOL"):
                # Interrupt only user requests, never protocol probes. This is
                # one-way cancellation, not a retry of the original request.
                try:
                    self._write(encode_message(CANCEL, b"", seq=self._seq.next()))
                except Exception:
                    pass
            try:
                self.close()
            except Exception:
                pass
            raise

    def _receive(self, deadline, cancelled, request_seq):
        while True:
            self._check(deadline, cancelled)
            try:
                frame = pop_frame(self._buffer)
            except ValueError:
                raise LinkError("PROTOCOL") from None
            if frame is None:
                remaining = max(1, int((deadline - time.monotonic()) * 1000))
                chunk = self._read(RX_BUFFER_SIZE, min(200, remaining))
                if not chunk:
                    continue
                if len(chunk) > RX_BUFFER_SIZE:
                    raise LinkError("PROTOCOL")
                self._buffer.extend(chunk)
                continue
            try:
                decoded = decode(frame)
            except ValueError:
                raise LinkError("PROTOCOL") from None
            # USB command replies must stay on this link's route and source.
            if decoded.channel != 0 or decoded.packet_src != 0:
                raise LinkError("PROTOCOL")
            if decoded.packet_type == PACKET_TYPE_ACK:
                if decoded.seq != request_seq:
                    raise LinkError("PROTOCOL")
                continue
            # Device TX is global across routes: allow gaps and wrap, but not
            # consecutive duplicate business replies. ACKs use the host cursor.
            if decoded.seq == self._last_response_seq:
                raise LinkError("PROTOCOL")
            try:
                message = split_message(decoded.payload)
                self._last_response_seq = decoded.seq
                self._pending = message[0] in (BUTTON_REQUEST, TX_REQUEST)
                return message
            except ValueError:
                raise LinkError("PROTOCOL") from None

    def abort_pending(self):
        if not self._closed and self._pending:
            try:
                self._write(encode_message(CANCEL, b"", seq=self._seq.next()))
            except Exception:
                pass
        try:
            self.close()
        except Exception:
            pass

    def close(self):
        if not self._closed:
            self._closed = True
            self._buffer.clear()
            self._pending = False
            self.handshaked = False
            self.eventless = False
            self._close()

    @staticmethod
    def _check(deadline, cancelled):
        if cancelled is not None and cancelled.is_set():
            raise LinkError("CANCELLED")
        if time.monotonic() >= deadline:
            raise LinkError("TIMEOUT")


V1_REPORT_SIZE = 64
V1_MAX_MESSAGE = 1024 * 1024
_V1_INTERACTIVE = (GET_PUBLIC_KEY, GET_ADDRESS, SIGN_MESSAGE, SIGN_TX, TX_ACK, BUTTON_ACK,
                   V1_GET_PASSPHRASE_STATE, V1_PASSPHRASE_ACK, V1_PIN_INPUT_ON_DEVICE)


class LinkV1:
    """Protocol V1 pipe: 64-byte reports, "?##" + type + length, then "?" + data.

    The same exchange() contract as Link, so the Bitcoin flows stay shared. V1 has
    no sequence numbers or link ACKs; one reply answers each request.
    """

    protocol = 1

    def __init__(self, read, write, close=None):
        self._read = read
        self._write = write
        self._close = close or (lambda: None)
        self._closed = False
        self._pending = False
        self.handshaked = False
        self.eventless = False

    def exchange(self, msg_type, payload, *, deadline, cancelled):
        if self._closed:
            raise LinkError("STALE")
        try:
            Link._check(deadline, cancelled)
            self._pending = msg_type in _V1_INTERACTIVE
            for report in self._reports(msg_type, payload):
                self._write(report)
            message = self._receive(deadline, cancelled)
            self._pending = message[0] in (BUTTON_REQUEST, TX_REQUEST)
            return message
        except LinkError as error:
            if self._pending and error.code in ("CANCELLED", "TIMEOUT", "PROTOCOL"):
                # One-way Cancel for a request the user is answering on the device.
                try:
                    for report in self._reports(CANCEL, b""):
                        self._write(report)
                except Exception:
                    pass
            try:
                self.close()
            except Exception:
                pass
            raise

    @staticmethod
    def _reports(msg_type, payload):
        data = b"##" + msg_type.to_bytes(2, "big") + len(payload).to_bytes(4, "big") + payload
        reports = []
        while True:
            reports.append((b"?" + data[:V1_REPORT_SIZE - 1]).ljust(V1_REPORT_SIZE, b"\0"))
            data = data[V1_REPORT_SIZE - 1:]
            if not data:
                return reports

    def _report(self, deadline, cancelled):
        while True:
            Link._check(deadline, cancelled)
            remaining = max(1, int((deadline - time.monotonic()) * 1000))
            report = self._read(V1_REPORT_SIZE, min(200, remaining))
            if not report:
                continue
            if len(report) != V1_REPORT_SIZE or report[:1] != b"?":
                raise LinkError("PROTOCOL")
            return report

    def _receive(self, deadline, cancelled):
        first = self._report(deadline, cancelled)
        if first[1:3] != b"##":
            raise LinkError("PROTOCOL")
        msg_type = int.from_bytes(first[3:5], "big")
        length = int.from_bytes(first[5:9], "big")
        if length > V1_MAX_MESSAGE:
            raise LinkError("PROTOCOL")
        body = bytearray(first[9:])
        while len(body) < length:
            body.extend(self._report(deadline, cancelled)[1:])
        return msg_type, bytes(body[:length])

    def cancel_stale(self, timeout=1.5):
        """End a prompt another host left open, and drop the device's reply.

        A V1 device inside a workflow (or just woken from idle) does not answer the
        next request until it gets a Cancel. Seen on Classic after the OneKey app or
        an idle period; an idle device answers Cancel with a Failure.
        """
        for report in self._reports(CANCEL, b""):
            self._write(report)
        try:
            self._receive(time.monotonic() + timeout, None)
        except LinkError as error:
            if error.code != "TIMEOUT":
                raise

    def abort_pending(self):
        if not self._closed and self._pending:
            try:
                for report in self._reports(CANCEL, b""):
                    self._write(report)
            except Exception:
                pass
        try:
            self.close()
        except Exception:
            pass

    def close(self):
        if not self._closed:
            self._closed = True
            self._pending = False
            self._close()
