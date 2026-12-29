import type { CommonParams, Response } from '../params';

export type MoneroTxKeyReason = 0 | 1;

export type MoneroTxKeyResult = {
  path: string;
  // Random 32-byte salt used with the private view key to derive the host decryption key.
  salt: string;
  // ChaCha20-Poly1305 sealed tx private keys (present when reason is 0).
  txKeys?: string;
  // ChaCha20-Poly1305 sealed tx derivations (present when reason is 1).
  txDerivations?: string;
};

export type MoneroGetTxKeyParams = {
  // Account path, m/44'/128'/account'
  path: string | number[];
  // 0 mainnet, 1 testnet, 2 stagenet
  networkType?: number;
  // 32-byte hex salt returned during MoneroSignTransaction (maps to protobuf salt1)
  salt: string;
  // 32-byte hex randMult returned during MoneroSignTransaction (maps to protobuf salt2)
  randMult: string;
  // Encrypted tx keys blob returned during MoneroSignTransaction (hex)
  txEncKeys: string;
  // 32-byte hex tx prefix hash
  txPrefixHash: string;
  // 0 = export tx private keys (default), 1 = export tx derivations
  reason?: MoneroTxKeyReason;
  // Recipient's 32-byte public view key (hex); required when reason is 1
  viewPublicKey?: string;
};

export declare function moneroGetTxKey(
  connectId: string,
  deviceId: string,
  params: CommonParams & MoneroGetTxKeyParams
): Response<MoneroTxKeyResult>;
