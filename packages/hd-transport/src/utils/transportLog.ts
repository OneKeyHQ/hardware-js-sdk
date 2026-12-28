import type { ProtocolType } from '../types';

const REDACTED = '[REDACTED]';

const SENSITIVE_LOG_KEYS = new Set([
  'accesstoken',
  'additionaltxpubkeys',
  'address',
  'apikey',
  'connectid',
  'constructorcalldata',
  'contractaddresssalt',
  'datachunk',
  'devicestate',
  'deviceid',
  'enckey',
  'entropy',
  'expectedpassphrasestate',
  'mnemonic',
  'outkey',
  'passphrase',
  'passphrasestate',
  'password',
  'pczt',
  'pin',
  'privatekey',
  'publickey',
  'seed',
  'secret',
  'seedfingerprint',
  'serialnumber',
  'session',
  'sessionid',
  'signature',
  'signedpczt',
  'token',
  'txpubkey',
  'ufvk',
  'uuid',
  'viewingkey',
  'walletsessionid',
  'watchkey',
  'xprv',
  'xpub',
]);

const normalizeLogKey = (key: string) => key.replace(/[_-]/g, '').toLowerCase();

const isSensitiveLogKey = (key: string) => {
  const normalizedKey = normalizeLogKey(key);
  return (
    SENSITIVE_LOG_KEYS.has(normalizedKey) ||
    normalizedKey.endsWith('address') ||
    normalizedKey.endsWith('privatekey') ||
    normalizedKey.endsWith('publickey') ||
    normalizedKey.endsWith('signature')
  );
};

const isSigningMessage = (messageName?: string) =>
  Boolean(messageName && /(?:sign|txack|transaction|pczt|calldata)/i.test(messageName));

// Key image and tx key exchanges carry per-output secrets under generic field names (iv, blob, salt).
const isMoneroSecretMessage = (messageName?: string) =>
  Boolean(messageName && /^Monero(?:KeyImage|GetTxKey|LiveRefresh)/.test(messageName));

// Authenticator import/export payloads carry both TOTP secrets and account labels/issuers.
const isTotpSecretMessage = (messageName?: string) =>
  Boolean(messageName && /^Totp(?:Import|Export|ExportResult)$/.test(messageName));

const redactLogValue = (value: unknown, seen: WeakSet<object>): unknown => {
  if (ArrayBuffer.isView(value)) {
    return `[BINARY:${value.byteLength}]`;
  }
  if (value instanceof ArrayBuffer) {
    return `[BINARY:${value.byteLength}]`;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactLogValue(item, seen));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }

  seen.add(value);
  const redacted = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      isSensitiveLogKey(key) && item !== null && item !== undefined
        ? REDACTED
        : redactLogValue(item, seen),
    ])
  );
  seen.delete(value);
  return redacted;
};

export function getSafeTransportLogPayload(value: unknown, messageName?: string): unknown {
  if (
    messageName?.startsWith('PQ') ||
    isSigningMessage(messageName) ||
    isMoneroSecretMessage(messageName) ||
    isTotpSecretMessage(messageName)
  ) {
    return REDACTED;
  }
  return redactLogValue(value, new WeakSet());
}

export function createTransportCallLog(
  name: string,
  protocol: ProtocolType,
  data: Record<string, unknown>
) {
  return {
    name,
    protocol,
    request: getSafeTransportLogPayload(data, name),
  };
}

const HIGH_VOLUME_CALLS = new Set(['FileWrite', 'FilesystemFileWrite', 'EmmcFileWrite']);

export function shouldSuppressHighVolumeCallLog(name: string) {
  return HIGH_VOLUME_CALLS.has(name);
}
