const assert = require('assert');
const fs = require('fs');
const path = require('path');
const protobuf = require('protobufjs');

const TOTP_WIRE_IDS = {
  // Real firmware-pro2 (origin/feat/utc_sync df93eb5b6) Device Control wire IDs:
  MessageType_DeviceTimeSync: 60470,
  MessageType_DeviceTimeGet: 60471,
  MessageType_DeviceTime: 60472,
  // Draft Authenticator TOTP Protocol V2 wire IDs:
  MessageType_DeviceTotpStatusGet: 61700,
  MessageType_DeviceTotpStatus: 61701,
  MessageType_DeviceTotpImport: 61702,
  MessageType_DeviceTotpImportAck: 61703,
  MessageType_DeviceTotpExportAuthorize: 61704,
  MessageType_DeviceTotpExportMetadata: 61705,
  MessageType_DeviceTotpExportSecrets: 61706,
  MessageType_DeviceTotpExportSecretsAck: 61707,
  MessageType_DeviceTotpExportClose: 61708,
};

function applyProtocolV2Totp(schema) {
  const source = protobuf
    .parse(fs.readFileSync(path.join(__dirname, 'proto/messages_totp.proto'), 'utf8'), {
      keepCase: true,
    })
    .root.lookup('hw.onekey.messages.totp')
    .toJSON();

  for (const [name, definition] of Object.entries(source.nested)) {
    if (Object.hasOwn(schema.nested, name)) {
      assert.deepStrictEqual(
        schema.nested[name],
        definition,
        `Protocol V2 TOTP contract drift: ${name}`
      );
    } else {
      schema.nested[name] = definition;
    }
  }

  const { values } = schema.nested.MessageType;
  for (const [name, id] of Object.entries(TOTP_WIRE_IDS)) {
    if (Object.hasOwn(values, name)) {
      assert.strictEqual(values[name], id, `Protocol V2 TOTP wire ID mismatch: ${name}`);
    } else {
      assert(
        !Object.values(values).includes(id),
        `Protocol V2 TOTP wire ID collision: ${name} (${id})`
      );
      values[name] = id;
    }
  }

  return schema;
}

if (require.main === module) {
  const file = process.argv[2];
  const schema = applyProtocolV2Totp(JSON.parse(fs.readFileSync(file, 'utf8')));
  fs.writeFileSync(file, `${JSON.stringify(schema, null, 2)}\n`);
}

module.exports = { applyProtocolV2Totp, TOTP_WIRE_IDS };
