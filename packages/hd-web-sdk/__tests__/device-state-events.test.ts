import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('hd-web-sdk device state events', () => {
  test('forwards DEVICE.STATE through the device event bridge and global listener', () => {
    const source = readFileSync(resolve(__dirname, '../src/index.ts'), 'utf8');
    const deviceEventHandler = source.slice(
      source.indexOf('case DEVICE_EVENT:'),
      source.indexOf('case IFRAME.CALLBACK:')
    );
    const globalEventListener = source.slice(
      source.indexOf('const addHardwareGlobalEventListener'),
      source.indexOf('const HardwareSDKLowLevel')
    );

    expect(deviceEventHandler).toContain('DEVICE.STATE');
    expect(deviceEventHandler).toContain('eventEmitter.emit(message.type, message.payload)');
    expect(globalEventListener).toContain('DEVICE.STATE');
    expect(globalEventListener).toContain('eventEmitter.on(eventName, (message: CoreMessage) => {');
    expect(globalEventListener).toContain('listener?.(emitMessage)');
  });

  test('rejects sensitive calls at the iframe receiver before logging or forwarding to Core', () => {
    const source = readFileSync(resolve(__dirname, '../src/iframe/index.ts'), 'utf8');
    const receiver = source.slice(source.indexOf('receiveHandler:'));
    expect(source).toContain('settings.isFrame = true');
    const guard = receiver.slice(0, receiver.indexOf('const blockLog'));
    expect(guard).toContain('message.type === IFRAME.CALL');
    expect(guard).toContain("'deviceTotpImport'");
    expect(guard).toContain("'deviceTotpExport'");
    expect(guard).toContain('return createErrorMessage(');
    expect(receiver.indexOf('_core?.handleMessage(message)')).toBeGreaterThan(guard.length);
  });

  test('blocks TOTP import/export before forwarding credentials to the hosted iframe', () => {
    const source = readFileSync(resolve(__dirname, '../src/index.ts'), 'utf8');
    const callFn = source.slice(
      source.indexOf('const call = async'),
      source.indexOf('const updateSettings =')
    );

    expect(source).toContain('IFRAME_BLOCKED_SENSITIVE_METHODS');
    expect(source).toContain("'deviceTotpImport'");
    expect(source).toContain("'deviceTotpExport'");
    expect(callFn.indexOf('IFRAME_BLOCKED_SENSITIVE_METHODS')).toBeGreaterThan(-1);
    expect(callFn.indexOf('IFRAME_BLOCKED_SENSITIVE_METHODS')).toBeLessThan(
      callFn.indexOf('sendMessage(')
    );
  });
});
