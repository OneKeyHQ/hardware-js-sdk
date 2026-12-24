import { UI_REQUEST } from '../../constants/ui-request';
import { BaseMethod } from '../BaseMethod';
import { validateParams } from '../helpers/paramsValidator';
import {
  PQ_KIND_PUBLIC_KEY,
  PQ_PUBLIC_KEY_BYTES,
  assertPQUsbTransport,
  receivePQChunkedResult,
  validatePQBindingParams,
} from './pqUtils';

import type { DeviceFirmwareRange } from '../../types';
import type { EVMPQSession } from '../../types/api/evmPQCreateSession';
import type { EthereumPQCreateSessionOneKey } from '@onekeyfe/hd-transport';

export default class EVMPQCreateSession extends BaseMethod<EthereumPQCreateSessionOneKey> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.checkDeviceId = true;
    this.allowDeviceMode = [...this.allowDeviceMode, UI_REQUEST.NOT_INITIALIZE];
    this.strictCheckDeviceSupport = true;

    validateParams(this.payload, [
      { name: 'expectedAddress', type: 'string', required: true },
      { name: 'account', type: 'string', required: true },
      { name: 'token', type: 'string', required: true },
      { name: 'chainId', type: 'uint' },
      { name: 'keepSession', type: 'boolean' },
    ]);

    this.params = validatePQBindingParams(this.payload);
  }

  getVersionRange(): DeviceFirmwareRange {
    return {
      model_pro2: {
        min: '0.0.0',
      },
    };
  }

  async run(): Promise<EVMPQSession> {
    assertPQUsbTransport(this.device);

    const commands = this.device.getCommands();
    const typedCall = commands.typedCall.bind(commands);

    try {
      const result = await receivePQChunkedResult({
        typedCall,
        initialType: 'EthereumPQCreateSessionOneKey',
        initialMessage: { ...this.params },
        expectedKind: PQ_KIND_PUBLIC_KEY,
        expectedTotal: PQ_PUBLIC_KEY_BYTES,
        expectedOwner: this.params.expected_address,
      });

      if (this.payload.keepSession !== false) {
        this.device.keepSession = true;
      }

      return {
        sessionId: result.sessionId,
        publicKey: result.dataHex,
        owner: result.owner as string,
        algorithm: result.algorithm,
      };
    } catch (error) {
      this.device.keepSession = false;
      throw error;
    }
  }
}
