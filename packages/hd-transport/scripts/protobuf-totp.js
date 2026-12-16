const assert = require('assert');
const fs = require('fs');
const path = require('path');
const protobuf = require('protobufjs');

const TOTP_WIRE_IDS = {
  // Real firmware-pro2 (origin/feat/utc_sync df93eb5b6) Device Control wire IDs:
  MessageType_DeviceTimeSync: 60470,
  MessageType_DeviceTimeGet: 60471,
  MessageType_DeviceTime: 60472,
  // Real firmware-pro2 (guowei0105/feat/pro2-totp-authenticator 761480ea9) TOTP wire IDs:
  MessageType_TotpCountGet: 61800,
  MessageType_TotpCount: 61801,
  MessageType_TotpImport: 61802,
  MessageType_TotpImportResult: 61803,
  MessageType_TotpExport: 61804,
  MessageType_TotpExportResult: 61805,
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
