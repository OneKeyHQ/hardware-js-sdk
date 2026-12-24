# onekeylib

Lightweight Python library for OneKey hardware wallets, derived from `trezorlib` (0.20.x) under **LGPL-3.0**.

## Supported Devices & Protocols

- **Protocol V1** (`WebUsbTransport` + `protocol_v1`): OneKey Classic, Classic 1S, Mini, Touch, Pro.
- **Protocol V2** (`ProtoLinkTransport` + `protocol_v2`): OneKey Pro 2, OneKey Neo (`1209:4f4c`, `proto_link` USB Bulk framing).
- **Bitcoin workflows** (`onekeylib.btc`): unified `get_public_node`, `get_address`, `sign_tx`, `sign_message` across both V1 and V2 sessions.

## Choosing and checking a wallet (Protocol V2)

Hosts that bind to one wallet, such as Electrum, use these `OneKeyClientV2` calls:

- `device_status()` reads the lock and wallet state without a prompt.
- `ask_pin(OneKeyPinType.ANY | MAIN)` asks for a PIN on the device. `MAIN` on a device unlocked by an Attach PIN locks it first.
- `lock()` locks the device and retires every wallet session it held.
- `get_session(PassphraseSetting.STANDARD_WALLET | ON_DEVICE | AUTO)` opens a wallet; `get_session(session_ref=session.id)` resumes one opened on this client.
- `get_current_session()` opens the wallet the unlocked device has active (for example an Attach PIN's hidden wallet) without a prompt.
- `SessionV2.btc_test_address` is the wallet's public identity: compare it with a saved wallet before use.
- `cancel_check`, a callable polled while waiting for a reply: when it returns True the request is abandoned, Cancel is sent if the device may be showing a prompt, the link is closed and `Cancelled` is raised.

## Trimmed Scope

Compared to upstream `trezorlib`, this package removes non-Bitcoin coins, THP, Trezor Bridge, BLE, CLI, and Trezor-specific bootloader/Safe3/5 code to keep the runtime dependency tree minimal (`libusb1` + `typing_extensions`).

## License

GNU Lesser General Public License v3.0 (`COPYING`).
Original work Copyright (C) SatoshiLabs and contributors; modifications Copyright (C) OneKey.
