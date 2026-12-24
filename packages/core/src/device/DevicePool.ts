import EventEmitter from 'events';

// eslint-disable-next-line import/no-cycle
import { Device } from './Device';
import { DEVICE } from '../events';
import { LoggerNames, getLogger } from '../utils';
import {
  canonicalizeCoreBleConnectId,
  isCaseInsensitiveBleEnv,
  isCoreBleConnectIdFoldable,
  matchesCoreConnectId,
} from '../utils/bleConnectId';
import { DataManager } from '../data-manager';
import TransportManager from '../data-manager/TransportManager';

import type { InitOptions } from './Device';
import type { OneKeyDeviceInfo as DeviceDescriptor } from '@onekeyfe/hd-transport';
import type DeviceConnector from './DeviceConnector';

const Log = getLogger(LoggerNames.DevicePool);

/**
 * A bootloader device's descriptor path is an all-zero placeholder serial, and
 * bootloader product ids are shared across models — so the path identifies
 * nothing. Matching the cache by it returns whichever device was seen first
 * (plug in a Mini then a Classic, and the Classic reports as a Mini).
 */
export const canPathIdentifyDevice = (path?: string) => !!path && !/^0+$/.test(path);

export type DeviceDescriptorDiff = {
  didUpdate: boolean;
  connected: DeviceDescriptor[];
  disconnected: DeviceDescriptor[];
  changedSessions: DeviceDescriptor[];
  changedDebugSessions: DeviceDescriptor[];
  acquired: DeviceDescriptor[];
  debugAcquired: DeviceDescriptor[];
  released: DeviceDescriptor[];
  debugReleased: DeviceDescriptor[];
  descriptors: DeviceDescriptor[];
};

const canonicalizeDescriptor = (descriptor: DeviceDescriptor): DeviceDescriptor => {
  const matchOptions = descriptor.commType ? { commType: descriptor.commType } : undefined;
  const canonicalId =
    typeof descriptor.id === 'string' && descriptor.id
      ? canonicalizeCoreBleConnectId(descriptor.id, matchOptions)
      : descriptor.id;
  const canonicalPath =
    typeof descriptor.path === 'string' && descriptor.path
      ? canonicalizeCoreBleConnectId(descriptor.path, matchOptions)
      : descriptor.path;
  if (canonicalId === descriptor.id && canonicalPath === descriptor.path) {
    return descriptor;
  }
  return {
    ...descriptor,
    id: canonicalId,
    path: canonicalPath,
  };
};

const isSameDescriptorPath = (left: DeviceDescriptor, right: DeviceDescriptor) => {
  if (left.commType && right.commType && left.commType !== right.commType) {
    return false;
  }
  if (left.path === right.path) return true;
  if (!left.path || !right.path) return false;
  return matchesCoreConnectId(left.path, right.path, {
    commType: left.commType ?? right.commType,
  });
};

const getDiff = (
  current: DeviceDescriptor[],
  descriptors: DeviceDescriptor[]
): DeviceDescriptorDiff => {
  const connected = descriptors.filter(
    d => current.find(x => isSameDescriptorPath(x, d)) === undefined
  );
  const disconnected = current.filter(
    d => descriptors.find(x => isSameDescriptorPath(x, d)) === undefined
  );
  const changedSessions = descriptors.filter(d => {
    const currentDescriptor = current.find(x => isSameDescriptorPath(x, d));
    if (currentDescriptor) {
      return currentDescriptor.session !== d.session;
    }
    return false;
  });
  const acquired = changedSessions.filter(d => typeof d.session === 'string');
  const released = changedSessions.filter(d => typeof d.session !== 'string');

  const changedDebugSessions = descriptors.filter(d => {
    const currentDescriptor = current.find(x => isSameDescriptorPath(x, d));
    if (currentDescriptor) {
      return currentDescriptor.debugSession !== d.debugSession;
    }
    return false;
  });
  const debugAcquired = changedSessions.filter(d => typeof d.debugSession === 'string');
  const debugReleased = changedSessions.filter(d => typeof d.debugSession !== 'string');

  const didUpdate =
    connected.length + disconnected.length + changedSessions.length + changedDebugSessions.length >
    0;

  return {
    connected,
    disconnected,
    changedSessions,
    acquired,
    released,
    changedDebugSessions,
    debugAcquired,
    debugReleased,
    didUpdate,
    descriptors,
  };
};

export class DevicePool extends EventEmitter {
  static current: DeviceDescriptor[] | null = null;

  static upcoming: DeviceDescriptor[] = [];

  static connectedPool: DeviceDescriptor[] = [];

  static disconnectPool: DeviceDescriptor[] = [];

  static devicesCache: Record<string, Device> = {};

  static emitter = new EventEmitter();

  static connector: DeviceConnector;

  static setConnector(connector: DeviceConnector) {
    this.connector = connector;
  }

  static getCachedDevice(connectId?: string, commType?: string): Device | undefined {
    if (!connectId) return undefined;
    const exactCandidate = this.devicesCache[connectId];
    if (
      exactCandidate &&
      (!commType ||
        !exactCandidate.originalDescriptor?.commType ||
        exactCandidate.originalDescriptor.commType === commType)
    ) {
      return exactCandidate;
    }
    const entries = Object.entries(this.devicesCache);
    // Prefer exact match (including namespaced entries) before eligible folded matches.
    const exactNamespaced = entries.find(([, device]) => {
      const candidateCommType = device?.originalDescriptor?.commType;
      if (commType && candidateCommType && candidateCommType !== commType) {
        return false;
      }
      const candidateId =
        device?.getConnectId?.() ||
        device?.originalDescriptor?.path ||
        device?.originalDescriptor?.id;
      return candidateId === connectId;
    });
    if (exactNamespaced) {
      return exactNamespaced[1];
    }
    // Folded lookup is allowed only when the caller established an explicit commType
    // or the active environment itself has case-insensitive BLE locators (RN / Noble).
    const canFoldLookup =
      commType !== undefined || isCaseInsensitiveBleEnv(DataManager.getSettings?.('env'));
    if (!canFoldLookup) {
      return undefined;
    }
    const matchedEntry = entries.find(([cacheKey, device]) => {
      const candidateCommType = device?.originalDescriptor?.commType;
      if (commType && candidateCommType && candidateCommType !== commType) {
        return false;
      }
      const keyToMatch =
        device?.getConnectId?.() ||
        device?.originalDescriptor?.path ||
        device?.originalDescriptor?.id ||
        cacheKey;
      return (
        matchesCoreConnectId(cacheKey, connectId, {
          commType: commType ?? candidateCommType,
        }) ||
        matchesCoreConnectId(keyToMatch, connectId, {
          commType: commType ?? candidateCommType,
        })
      );
    });
    return matchedEntry?.[1];
  }

  static async getDevices(
    descriptorList: DeviceDescriptor[],
    connectId?: string,
    initOptions?: InitOptions
  ) {
    // Log.debug('get device list: connectId: ', connectId);

    const devices: Record<string, Device> = {};
    const deviceList = [];

    // Prefer exact descriptor match before eligible folded BLE matches.
    const matchedDescriptor = connectId
      ? descriptorList.find(descriptor => descriptor.path === connectId) ??
        descriptorList.find(descriptor =>
          matchesCoreConnectId(descriptor.path, connectId, { commType: descriptor.commType })
        )
      : undefined;

    // If there is a connectId
    // it means that you only want to get data from cache
    if (connectId) {
      const device = this.getCachedDevice(connectId, matchedDescriptor?.commType);
      if (device) {
        const cachedPath = device.originalDescriptor.path;
        const exist = canPathIdentifyDevice(cachedPath)
          ? descriptorList.find(
              d =>
                d.path === cachedPath &&
                (!d.commType ||
                  !device.originalDescriptor.commType ||
                  d.commType === device.originalDescriptor.commType)
            ) ?? descriptorList.find(d => isSameDescriptorPath(d, device.originalDescriptor))
          : undefined;
        if (
          exist &&
          !initOptions?.forceProtocolDetection &&
          !(device.needReloadDevice && device.isUnacquired())
        ) {
          // Log.debug('find existed Device: ', connectId);
          device.updateDescriptor(canonicalizeDescriptor(exist), true);
          await this._refreshRuntimeState(device, initOptions);
          devices[connectId] = device;
          deviceList.push(device);
          await this._checkDevicePool(initOptions, connectId, exist);
          return { devices, deviceList };
        }
        Log.debug('found device in cache, but path is different: ', connectId);
      }
    }

    const descriptorsToInitialize = matchedDescriptor ? [matchedDescriptor] : descriptorList;

    for await (const rawDescriptor of descriptorsToInitialize) {
      const descriptor = canonicalizeDescriptor(rawDescriptor);
      const device = await this._createDevice(descriptor, initOptions);

      const deviceConnectId = device.getConnectId();
      if (deviceConnectId) {
        const existingCache = this.getCachedDevice(deviceConnectId, descriptor.commType);
        if (existingCache && existingCache !== device) {
          existingCache.updateDescriptor(descriptor, true);
        }
        for (const existingKey of Object.keys(this.devicesCache)) {
          const existingDevice = this.devicesCache[existingKey];
          const existingCommType = existingDevice?.originalDescriptor?.commType;
          const isCompatibleCommType =
            !existingCommType || !descriptor.commType || existingCommType === descriptor.commType;
          const existingId =
            existingDevice?.getConnectId?.() ||
            existingDevice?.originalDescriptor?.path ||
            existingDevice?.originalDescriptor?.id ||
            existingKey;
          if (
            isCompatibleCommType &&
            existingKey !== deviceConnectId &&
            (matchesCoreConnectId(existingKey, deviceConnectId, {
              commType: descriptor.commType ?? existingCommType,
            }) ||
              matchesCoreConnectId(existingId, deviceConnectId, {
                commType: descriptor.commType ?? existingCommType,
              }))
          ) {
            delete this.devicesCache[existingKey];
          }
        }
        const occupant = this.devicesCache[deviceConnectId];
        const occupantCommType = occupant?.originalDescriptor?.commType;
        const hasIncompatibleOccupant =
          !!occupant &&
          !!occupantCommType &&
          !!descriptor.commType &&
          occupantCommType !== descriptor.commType;
        const storageKey = hasIncompatibleOccupant
          ? `${descriptor.commType}\0${deviceConnectId}`
          : deviceConnectId;
        this.devicesCache[storageKey] = device;
        devices[deviceConnectId] = device;
      }

      deviceList.push(device);
    }
    // Log.debug('get devices result : ', devices, deviceList);
    // console.log('device poll -> connected: ', this.connectedPool);
    // console.log('device poll -> disconnected: ', this.disconnectPool);
    await this._checkDevicePool(
      initOptions,
      matchedDescriptor ? connectId : undefined,
      matchedDescriptor
    );
    return { devices, deviceList };
  }

  static clearDeviceCache(connectId?: string) {
    // Log.debug('clear device pool cache: connectId', connectId);
    // Log.debug('clear device pool cache: ', this.devicesCache);
    if (!connectId) return;
    const exactDevice = this.devicesCache[connectId];
    const exactCommType = exactDevice?.originalDescriptor?.commType;
    if (exactDevice) {
      delete this.devicesCache[connectId];
      // An exact non-foldable (opaque/WebBLE/USB) entry must not sweep folded BLE aliases.
      if (exactCommType && !isCoreBleConnectIdFoldable(connectId, { commType: exactCommType })) {
        return;
      }
    }
    if (!exactCommType && !isCaseInsensitiveBleEnv(DataManager.getSettings?.('env'))) {
      return;
    }
    for (const cacheKey of Object.keys(this.devicesCache)) {
      const device = this.devicesCache[cacheKey];
      const candidateCommType = device?.originalDescriptor?.commType;
      const isCompatibleCommType =
        !exactCommType || !candidateCommType || candidateCommType === exactCommType;
      if (isCompatibleCommType) {
        const candidateId =
          device?.getConnectId?.() ||
          device?.originalDescriptor?.path ||
          device?.originalDescriptor?.id ||
          cacheKey;
        if (
          matchesCoreConnectId(cacheKey, connectId, {
            commType: exactCommType ?? candidateCommType,
          }) ||
          matchesCoreConnectId(candidateId, connectId, {
            commType: exactCommType ?? candidateCommType,
          })
        ) {
          delete this.devicesCache[cacheKey];
        }
      }
    }
  }

  static async _createDevice(
    rawDescriptor: DeviceDescriptor,
    initOptions?: InitOptions
  ): Promise<Device> {
    const descriptor = canonicalizeDescriptor(rawDescriptor);
    const cachedDevice = this.getDeviceByPath(descriptor.path, descriptor.commType);
    const forceProtocolDetection = initOptions?.forceProtocolDetection === true;
    const isNewDevice = !cachedDevice;
    const device = cachedDevice ?? Device.fromDescriptor(descriptor);
    if (
      isNewDevice ||
      forceProtocolDetection ||
      (device.needReloadDevice && device.isUnacquired())
    ) {
      // Wipe invalidates state while the same USB path can remain discoverable.
      if (cachedDevice) device.updateDescriptor(descriptor, true);
      device.deviceConnector = this.connector;
      // Search/discovery acquires outside Device.run(). Start a new attempt so
      // a previous user cancel does not hide this device from later searches.
      device.beginConnectionAttempt?.();
      const bleGuardOptions =
        initOptions?.onlyConnectBleDevice !== undefined || initOptions?.abortSignal !== undefined
          ? {
              ...(initOptions.onlyConnectBleDevice !== undefined
                ? { onlyConnectBleDevice: initOptions.onlyConnectBleDevice }
                : {}),
              ...(initOptions.abortSignal !== undefined
                ? { abortSignal: initOptions.abortSignal }
                : {}),
            }
          : undefined;
      if (forceProtocolDetection && !isNewDevice) {
        await device.acquire(initOptions?.connectProtocol, {
          forceProtocolDetection: true,
          ...bleGuardOptions,
        });
      } else {
        await device.connect(initOptions?.connectProtocol, {
          forceProtocolDetection: initOptions?.forceProtocolDetection,
          ...bleGuardOptions,
        });
      }
      try {
        if (!initOptions?.onlyConnectBleDevice) {
          if (initOptions?.refreshRuntimeState && !device.isProtocolV2()) {
            // Discovery must not abort an on-device creation or recovery workflow.
            await device.getFeatures({ timeoutMs: initOptions?.timeoutMs ?? 25 * 1000 });
            await TransportManager.reconfigure(device.features);
          } else {
            await device.initialize(initOptions);
          }
        }
        if (initOptions?.refreshRuntimeState && device.isProtocolV2()) {
          await this._refreshProtocolV2DiscoveryState(device);
        }
      } finally {
        await device.release();
      }
    }
    return device;
  }

  static async _refreshRuntimeState(device: Device, initOptions?: InitOptions) {
    if (!initOptions?.refreshRuntimeState || !device.isProtocolV2()) return;
    let refreshError: unknown;
    await device.run(
      async () => {
        try {
          await this._refreshProtocolV2DiscoveryState(device);
        } catch (error) {
          // Device.run releases after the callback; then propagate the actual read error.
          refreshError = error;
        }
      },
      {
        connectProtocol: initOptions.connectProtocol,
        forceProtocolDetection: initOptions.forceProtocolDetection,
      }
    );
    if (refreshError instanceof Error) throw refreshError;
    if (refreshError) throw new Error(String(refreshError));
  }

  /**
   * Device lists require live mode and name data. A status failure remains a connection
   * error; settings only supplies a label, so its failure retains the existing name.
   * Device.getDeviceState skips unsupported status/settings calls in loader mode.
   */
  static async _refreshProtocolV2DiscoveryState(device: Device) {
    await device.getDeviceState({
      refreshSections: ['status'],
    });
    try {
      await device.getDeviceState({
        refreshSections: ['settings'],
      });
    } catch (error) {
      Log.debug('Unable to refresh Protocol V2 device label during discovery', error);
    }
  }

  static async _checkDevicePool(
    initOptions?: InitOptions,
    connectId?: string,
    targetDescriptor?: DeviceDescriptor
  ) {
    await this._sendConnectMessage(initOptions, connectId, targetDescriptor);
    this._sendDisconnectMessage();
  }

  static async _sendConnectMessage(
    initOptions?: InitOptions,
    connectId?: string,
    targetDescriptor?: DeviceDescriptor
  ) {
    const hasExactPathMatch =
      !targetDescriptor &&
      !!connectId &&
      this.connectedPool.some(descriptor => descriptor.path === connectId);
    for (let i = this.connectedPool.length - 1; i >= 0; i--) {
      const descriptor = this.connectedPool[i];
      let shouldEmit = !connectId;
      if (connectId) {
        if (targetDescriptor) {
          shouldEmit = isSameDescriptorPath(descriptor, targetDescriptor);
        } else if (hasExactPathMatch) {
          shouldEmit = descriptor.path === connectId;
        } else {
          shouldEmit = matchesCoreConnectId(descriptor.path, connectId, {
            commType: descriptor.commType,
          });
        }
      }
      if (shouldEmit) {
        const device = await this._createDevice(descriptor, initOptions);
        Log.debug('emit DEVICE.CONNECT: ', device?.features);
        this.emitter.emit(DEVICE.CONNECT, device);
        this.connectedPool.splice(i, 1);
      }
    }
  }

  static _sendDisconnectMessage() {
    for (let i = this.disconnectPool.length - 1; i >= 0; i--) {
      const descriptor = this.disconnectPool[i];
      const device = descriptor?.path
        ? this.getDeviceByPath(descriptor.path, descriptor.commType)
        : null;
      if (device) {
        device.markTransportDisconnected();
        this.emitter.emit(DEVICE.DISCONNECT, device);
      }
      this.disconnectPool.splice(i, 1);
    }
  }

  static reportDeviceChange(upcoming: DeviceDescriptor[]) {
    const diff = getDiff(this.current || [], upcoming);

    this.upcoming = upcoming;
    this.current = this.upcoming;

    Log.debug('device pool -> current: ', this.current);
    Log.debug('device pool -> upcomming: ', this.upcoming);
    Log.debug('DeviceCache.reportDeviceChange diff: ', diff);

    if (!diff.didUpdate) {
      return;
    }

    diff.connected.forEach(d => {
      const device = this.getDeviceByPath(d.path, d.commType);
      if (!device) {
        this._addConnectedDeviceToPool(d);
        return;
      }
      Log.debug('emit DEVICE.CONNECT: ', device.features);
      this.emitter.emit(DEVICE.CONNECT, device);
    });

    diff.disconnected.forEach(d => {
      this._removeDeviceFromConnectedPool(d.path, d.commType);
      const device = this.getDeviceByPath(d.path, d.commType);
      if (!device) {
        this._addDisconnectedDeviceToPool(d);
        return;
      }

      Log.debug('emit DEVICE.DISCONNECT: ', device.features);
      device.markTransportDisconnected();
      this.emitter.emit(DEVICE.DISCONNECT, device);
    });
  }

  static getDeviceByPath(path: string, commType?: string) {
    // A path that cannot identify a device would match an arbitrary cache entry,
    // so report a miss and let the caller read the device instead.
    if (!canPathIdentifyDevice(path)) return undefined;
    const cachedDevices = Object.values(this.devicesCache);
    const exactMatch = cachedDevices.find(d => {
      const cachedCommType = d.originalDescriptor.commType;
      if (commType && cachedCommType && cachedCommType !== commType) {
        return false;
      }
      return d.originalDescriptor.path === path;
    });
    if (exactMatch) return exactMatch;
    if (commType === undefined && !isCaseInsensitiveBleEnv(DataManager.getSettings?.('env'))) {
      return undefined;
    }
    return cachedDevices.find(d => {
      const cachedCommType = d.originalDescriptor.commType;
      if (commType && cachedCommType && cachedCommType !== commType) {
        return false;
      }
      return matchesCoreConnectId(d.originalDescriptor.path, path, {
        commType: commType ?? cachedCommType,
      });
    });
  }

  static _addConnectedDeviceToPool(descriptor: DeviceDescriptor) {
    const existDescriptorIndex = this.connectedPool.findIndex(d =>
      isSameDescriptorPath(d, descriptor)
    );
    if (existDescriptorIndex > -1) {
      this.connectedPool.splice(existDescriptorIndex, 1, descriptor);
      return;
    }

    this.connectedPool.push(descriptor);
  }

  static _removeDeviceFromConnectedPool(path: string, commType?: string) {
    const exactIndex = this.connectedPool.findIndex(d => {
      if (commType && d.commType && d.commType !== commType) {
        return false;
      }
      return d.path === path;
    });
    if (exactIndex > -1) {
      this.connectedPool.splice(exactIndex, 1);
      return;
    }
    const index = this.connectedPool.findIndex(d => {
      if (commType && d.commType && d.commType !== commType) {
        return false;
      }
      return matchesCoreConnectId(d.path, path, { commType: commType ?? d.commType });
    });
    if (index > -1) {
      this.connectedPool.splice(index, 1);
    }
  }

  static _addDisconnectedDeviceToPool(descriptor: DeviceDescriptor) {
    const existDescriptorIndex = this.disconnectPool.findIndex(d =>
      isSameDescriptorPath(d, descriptor)
    );
    if (existDescriptorIndex > -1) {
      this.disconnectPool.splice(existDescriptorIndex, 1, descriptor);
      return;
    }

    this.disconnectPool.push(descriptor);
  }

  static resetState() {
    this.current = null;
    this.upcoming = [];
    this.connectedPool = [];
    this.disconnectPool = [];
    this.devicesCache = {};

    Log.debug('DevicePool state has been reset');
  }

  static dispose() {
    this.resetState();
    this.emitter.removeAllListeners();
  }
}
