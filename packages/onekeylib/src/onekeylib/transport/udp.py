# This file is part of the OneKey Python library, derived from the Trezor project.
#
# Copyright (C) SatoshiLabs and contributors
# Modifications Copyright (C) OneKey
#
# This library is free software: you can redistribute it and/or modify
# it under the terms of the GNU Lesser General Public License version 3
# as published by the Free Software Foundation.
#
# This library is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU Lesser General Public License for more details.
#
# You should have received a copy of the License along with this library.
# If not, see <https://www.gnu.org/licenses/lgpl-3.0.html>.

from __future__ import annotations

import ipaddress
import logging
import socket
import time
from typing import TYPE_CHECKING, Iterable, Tuple

from ..log import DUMP_PACKETS
from . import Timeout, Transport, TransportException

if TYPE_CHECKING:
    from ..models import OneKeyModel

SOCKET_TIMEOUT = 0.1

LOG = logging.getLogger(__name__)


class UdpTransport(Transport):

    DEFAULT_HOST = "127.0.0.1"
    DEFAULT_PORT = 21324
    PATH_PREFIX = "udp"
    ENABLED = True
    CHUNK_SIZE = 64

    def __init__(self, device: str | None = None) -> None:
        if not device:
            host = UdpTransport.DEFAULT_HOST
            port = UdpTransport.DEFAULT_PORT
        else:
            devparts = device.split(":")
            host = devparts[0]
            port = int(devparts[1]) if len(devparts) > 1 else UdpTransport.DEFAULT_PORT
        self.device: Tuple[str, int] = (host, port)

        self.socket: socket.socket | None = None
        super().__init__()

    @classmethod
    def _try_path(cls, path: str) -> "UdpTransport":
        d = cls(path)
        try:
            d.open()
            if d.is_ready():
                return d
            else:
                raise TransportException(
                    f"No OneKey device found at address {d.get_path()}"
                )
        except Exception as e:
            raise TransportException(f"Error opening {d.get_path()}") from e

        finally:
            d.close()

    @classmethod
    def enumerate(
        cls, models: Iterable["OneKeyModel"] | None = None
    ) -> Iterable["UdpTransport"]:
        # The emulator carries host PIN/passphrase acknowledgements in clear text,
        # so it is never probed during automatic discovery. Select it explicitly
        # with a `udp:` path (argument or ONEKEY_PATH).
        return []

    @classmethod
    def find_by_path(cls, path: str, prefix_search: bool = False) -> "UdpTransport":
        try:
            address = path.replace(f"{cls.PATH_PREFIX}:", "")
            return cls._try_path(address)
        except TransportException:
            if not prefix_search:
                raise

        assert prefix_search  # otherwise we would have raised above
        return super().find_by_path(path, prefix_search)

    def get_path(self) -> str:
        return "{}:{}:{}".format(self.PATH_PREFIX, *self.device)

    @staticmethod
    def _is_loopback(address: str) -> bool:
        try:
            return ipaddress.ip_address(address.split("%", 1)[0]).is_loopback
        except ValueError:
            return False

    def _open(self) -> None:
        host, port = self.device
        # Resolve locally: `localhost` maps to IPv4 loopback, which emulators listen
        # on, and any other host must already be a numeric loopback address. No host
        # string reaches a DNS resolver.
        address = "127.0.0.1" if host.lower() == "localhost" else host
        if not self._is_loopback(address):
            raise TransportException(
                f"UDP emulator transport is restricted to loopback addresses, got: {host}"
            )
        try:
            infos = socket.getaddrinfo(
                address, port, type=socket.SOCK_DGRAM, flags=socket.AI_NUMERICHOST
            )
        except OSError as e:
            raise TransportException(f"Invalid UDP emulator address: {host}") from e
        if not infos or not all(self._is_loopback(info[4][0]) for info in infos):
            raise TransportException(
                f"UDP emulator transport is restricted to loopback addresses, got: {host}"
            )
        family, socktype, proto, _canon, sockaddr = infos[0]
        sock = socket.socket(family, socktype, proto)
        try:
            sock.connect(sockaddr)
            # Verify the destination the kernel actually bound, not only the host string.
            if not self._is_loopback(sock.getpeername()[0]):
                raise TransportException("UDP emulator peer is not a loopback address")
            sock.settimeout(SOCKET_TIMEOUT)
        except BaseException:
            sock.close()
            raise
        self.socket = sock

    def _close(self) -> None:
        if self.socket is not None:
            self.socket.close()
        self.socket = None

    def write_chunk(self, chunk: bytes, /) -> None:
        assert self.socket is not None
        if len(chunk) != 64:
            raise TransportException("Unexpected data length")
        LOG.log(DUMP_PACKETS, "sending UDP packet (%d bytes)", len(chunk))
        self.socket.sendall(chunk)

    def read_chunk(self, *, timeout: float | None = None) -> bytes:
        assert self.socket is not None
        start = time.time()
        while True:
            try:
                chunk = self.socket.recv(64)
                break
            except socket.timeout:
                if timeout is not None and time.time() - start > timeout:
                    raise Timeout(f"Timeout reading UDP packet ({timeout}s)")
        LOG.log(DUMP_PACKETS, "received UDP packet (%d bytes)", len(chunk))
        if len(chunk) != 64:
            raise TransportException(f"Unexpected chunk size: {len(chunk)}")
        return chunk

    def find_debug(self) -> "UdpTransport":
        host, port = self.device
        return UdpTransport(f"{host}:{port + 1}")

    def wait_until_ready(self, timeout: float = 10) -> None:
        with self:
            start = time.monotonic()
            while True:
                if self.is_ready():
                    break
                elapsed = time.monotonic() - start
                if elapsed >= timeout:
                    raise Timeout("Timed out waiting for connection.")

                time.sleep(0.05)

    def is_open(self) -> bool:
        return self.socket is not None

    def is_ready(self) -> bool:
        """Test if the device is listening."""
        if not self.is_open():
            return False
        assert self.socket is not None  # pyright fails otherwise
        try:
            LOG.log(DUMP_PACKETS, f"PINGing {self.device}")
            self.socket.sendall(b"PINGPING")
            resp = self.socket.recv(8)
        except TimeoutError:
            LOG.log(DUMP_PACKETS, f"Ping to {self.device} timed out")
            return False
        except Exception as e:
            LOG.debug(f"Error while PINGing {self.device}: %s", e)
            return False
        return resp == b"PONGPONG"
