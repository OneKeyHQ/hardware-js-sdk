"""USB transport for OneKey devices, using host Python/native libusb.

The native library is loaded from the host, never from a member of the plugin zip.
Pro 2 and Neo (Protocol V2) use bulk endpoints on the vendor-class interface 0xFF,
following firmware-pro2: vendor 0x1209, the 0x4Fxx ids first, then 0x53xx. Classic,
Classic 1S, Mini, Pure, Touch and Pro (Protocol V1) use the WebUSB interface: the
same vendor class with 64-byte interrupt endpoints.
"""

import atexit
import threading

from .frame import RX_BUFFER_SIZE
from .link import V1_REPORT_SIZE, Link, LinkError, LinkV1


USB_VID = 0x1209
USB_PIDS_PREFERRED = (0x4F4A, 0x4F4B, 0x4F4C)
USB_PIDS_FALLBACK = (0x53C0, 0x53C1)
USB_PIDS = USB_PIDS_PREFERRED + USB_PIDS_FALLBACK
USB_CLASS_VENDOR = 0xFF
# Protocol V1 application ids. Trezor devices share 1209:53C1 and 534C:0001; the
# session rejects them by their Features. Bootloader ids cannot sign and are skipped.
V1_IDS = ((0x1209, 0x53C1), (0x1209, 0x4F4B), (0x534C, 0x0001))

_usb_context = None
_usb_context_lock = threading.Lock()


def _close_context():
    global _usb_context
    with _usb_context_lock:
        ctx = _usb_context
        _usb_context = None
    if ctx is not None:
        try:
            ctx.close()
        except Exception:
            pass


atexit.register(_close_context)


def _usb1():
    try:
        import usb1
    except Exception:
        raise LinkError("USB_UNAVAILABLE") from None
    return usb1


def check_available():
    try:
        context = _usb1().USBContext()
        context.open()
        context.close()
    except Exception:
        raise ImportError("OneKey requires python-libusb1 and native libusb") from None


def _context():
    global _usb_context
    with _usb_context_lock:
        if _usb_context is None:
            usb1 = _usb1()
            ctx = usb1.USBContext()
            ctx.open()
            _usb_context = ctx
        return _usb_context


def _endpoints(device, usb1, transfer=None):
    """(interface, in, out) of the vendor interface with endpoints of this transfer type."""
    bulk = usb1.libusb1.LIBUSB_TRANSFER_TYPE_BULK if transfer is None else transfer
    incoming = usb1.libusb1.LIBUSB_ENDPOINT_IN
    try:
        config = device[0]
    except Exception:
        return None
    for interface_index in range(config.getNumInterfaces()):
        setting = config[interface_index][0]
        if setting.getClass() != USB_CLASS_VENDOR:
            continue
        ep_in = ep_out = None
        for endpoint in setting:
            if endpoint.getAttributes() & 0x03 != bulk:
                continue
            address = endpoint.getAddress()
            if address & incoming:
                ep_in = address
            else:
                ep_out = address
        if ep_in is not None and ep_out is not None:
            return setting.getNumber(), ep_in, ep_out
    return None


def _path(device):
    ports = ".".join(str(port) for port in device.getPortNumberList())
    return f"{device.getBusNumber():03d}:{ports}"


def _route(device, usb1):
    """(interface, in, out, protocol) for a supported OneKey device, else None."""
    ids = (device.getVendorID(), device.getProductID())
    if ids[0] == USB_VID and ids[1] in USB_PIDS:
        ends = _endpoints(device, usb1)
        if ends is not None:
            return ends + (2,)
    if ids in V1_IDS:
        ends = _endpoints(device, usb1, usb1.libusb1.LIBUSB_TRANSFER_TYPE_INTERRUPT)
        if ends is not None:
            return ends + (1,)
    return None


def list_paths():
    usb1 = _usb1()
    preferred = []
    fallback = []
    for device in _context().getDeviceIterator(skip_on_error=True):
        route = _route(device, usb1)
        if route is None:
            continue
        bucket = preferred if route[3] == 2 and device.getProductID() in USB_PIDS_PREFERRED else fallback
        bucket.append(_path(device))
    return preferred + fallback


def open_path(path):
    usb1 = _usb1()
    for device in _context().getDeviceIterator(skip_on_error=True):
        if _path(device) != path:
            continue
        route = _route(device, usb1)
        if route is None:
            break
        number, ep_in, ep_out, protocol = route
        try:
            handle = device.open()
        except Exception:
            raise LinkError("USB_UNAVAILABLE") from None
        manually_detached = False
        try:
            handle.setAutoDetachKernelDriver(True)
        except Exception:
            try:
                if handle.kernelDriverActive(number):
                    handle.detachKernelDriver(number)
                    manually_detached = True
            except Exception:
                pass
        try:
            handle.claimInterface(number)
        except Exception:
            if manually_detached:
                try:
                    handle.attachKernelDriver(number)
                except Exception:
                    pass
            handle.close()
            raise LinkError("USB_UNAVAILABLE") from None

        bulk = protocol == 2

        def read(size, timeout_ms, handle=handle, ep_in=ep_in, bulk=bulk):
            try:
                if not bulk:
                    return bytes(handle.interruptRead(ep_in, V1_REPORT_SIZE, timeout_ms))
                return bytes(handle.bulkRead(ep_in, size, timeout_ms))
            except usb1.USBErrorTimeout as error:
                received = getattr(error, "received", None)
                return bytes(received) if received else b""
            except Exception:
                raise LinkError("SDK_FAILED") from None

        def write(data, handle=handle, ep_out=ep_out, bulk=bulk):
            try:
                written = (handle.bulkWrite(ep_out, data, 1000) if bulk
                           else handle.interruptWrite(ep_out, data, 1000))
            except Exception:
                raise LinkError("SDK_FAILED") from None
            if written != len(data):
                raise LinkError("SDK_FAILED")

        def close(handle=handle, number=number, manually_detached=manually_detached):
            try:
                handle.releaseInterface(number)
            finally:
                if manually_detached:
                    try:
                        handle.attachKernelDriver(number)
                    except Exception:
                        pass
                handle.close()

        try:
            # Reclaim does not flush a device endpoint. Discard the old claim's
            # replies before issuing the new, response-validated V2 probe.
            for _ in range(20):
                if not read(RX_BUFFER_SIZE, 50):
                    break
            else:
                raise LinkError("PROTOCOL")
            link = Link(read, write, close) if bulk else LinkV1(read, write, close)
            if not bulk:
                link.cancel_stale()
        except BaseException:
            close()
            raise
        return link
    raise LinkError("SDK_FAILED")
