import { UI_REQUEST } from '../../constants/ui-request';
import { BaseMethod } from '../BaseMethod';
import { validateParams } from '../helpers/paramsValidator';
import {
  PQ_DIGEST_TIMEOUT_MS,
  PQ_HASH_BYTES,
  PQ_KIND_SIGNATURE,
  PQ_SESSION_ID_BYTES,
  PQ_SIGNATURE_BYTES,
  assertPQUsbTransport,
  normalizeFixedHexBytes,
  receivePQChunkedResult,
} from '../evm/pqUtils';

import type { DeviceFirmwareRange } from '../../types';
import type { PQSignDigestResult } from '../../types/api/pqSignDigest';
import type { PQSignDigestOneKey } from '@onekeyfe/hd-transport';

export default class PQSignDigest extends BaseMethod<PQSignDigestOneKey> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];
    this.strictCheckDeviceSupport = true;
    // Reuse the active USB session created by pqGetPublicKey without
    // prompting PIN/passphrase again; firmware wipes PQ state on non-PQ messages.
    this.useDevicePassphraseState = false;
    this.unlockPolicy = 'none';

    validateParams(this.payload, [
      { name: 'sessionId', type: 'string', required: true },
      { name: 'digest', type: 'string', required: true },
      { name: 'keepSession', type: 'boolean' },
    ]);

    this.params = {
      session_id: normalizeFixedHexBytes(this.payload.sessionId, PQ_SESSION_ID_BYTES, 'sessionId'),
      digest: normalizeFixedHexBytes(this.payload.digest, PQ_HASH_BYTES, 'digest'),
    };
  }

  getVersionRange(): DeviceFirmwareRange {
    return {
      model_pro2: {
        min: '0.0.0',
      },
    };
  }

  async run(): Promise<PQSignDigestResult> {
    try {
      assertPQUsbTransport(this.device);

      const commands = this.device.getCommands();
      const typedCall = commands.typedCall.bind(commands);

      const result = await receivePQChunkedResult({
        typedCall,
        initialType: 'PQSignDigestOneKey',
        initialMessage: { ...this.params },
        expectedKind: PQ_KIND_SIGNATURE,
        expectedTotal: PQ_SIGNATURE_BYTES,
        expectedSessionId: this.params.session_id,
        timeoutMs: PQ_DIGEST_TIMEOUT_MS,
      });

      return {
        sessionId: result.sessionId,
        signature: result.dataHex,
        algorithm: result.algorithm,
      };
    } finally {
      if (this.payload.keepSession !== true) {
        this.device.keepSession = false;
      }
    }
  }
}
