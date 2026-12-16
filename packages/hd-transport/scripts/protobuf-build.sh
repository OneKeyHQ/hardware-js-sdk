#!/usr/bin/env bash

set -euxo pipefail

PARENT_PATH=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
PACKAGE_ROOT="$PARENT_PATH/.."
REPO_ROOT="$PARENT_PATH/../../.."
CORE_MESSAGES_DIR="$REPO_ROOT/packages/core/src/data/messages"

SRC="../../submodules/firmware/common/protob"
DIST="."
LANG="typescript"

if [[ $# -ne 0 && $# -ne 3 ]]; then
    echo "must provide either 3 or 0 arguments. $# provided"
    exit 1
fi

if [[ $# -eq 3 ]]; then
    SRC=$1
    DIST=$2
    LANG=$3
fi

if [[ "$LANG" != "typescript" && "$LANG" != "flow" ]]; then
    echo "either typescript or flow must be specified as the third argument"
    exit 1
fi

if [[ "$SRC" = /* ]]; then
    SRC_PATH="$SRC"
else
    SRC_PATH="$PACKAGE_ROOT/$SRC"
fi

if [[ "$DIST" = /* ]]; then
    DIST_PATH="$DIST"
else
    DIST_PATH="$PACKAGE_ROOT/$DIST"
fi

V1_TMP_PROTO="$DIST_PATH/messages-tmp.proto"
V2_TMP_PROTO="$PARENT_PATH/messages-protocol-v2-tmp.proto"
trap 'rm -f "$V1_TMP_PROTO" "$V2_TMP_PROTO"' EXIT

echo "=== Building Protocol V1 messages ==="
echo 'syntax = "proto2";' > "$V1_TMP_PROTO"
echo 'import "google/protobuf/descriptor.proto";' >> "$V1_TMP_PROTO"
grep -hv -e '^import ' -e '^syntax' -e '^package' -e 'option java_' "$SRC_PATH"/messages*.proto \
| sed 's/ hw\.trezor\.messages\.common\./ /' \
| sed 's/ common\./ /' \
| sed 's/ ethereum_definitions\./ /' \
| sed 's/ management\./ /' \
| sed 's/^option /\/\/ option /' \
| grep -v '    reserved ' >> "$V1_TMP_PROTO"

# Classic 1s exposes these messages before the shared firmware submodule includes them.
# Wire contract: https://onekeygroup.slack.com/archives/C0A7BUG1DT6/p1791598732003599
node - "$V1_TMP_PROTO" <<'NODE'
const fs = require('fs');
const protoPath = process.argv[2];
let proto = fs.readFileSync(protoPath, 'utf8');
proto = proto.replace('enum MessageType {', `enum MessageType {
    MessageType_BabylonDeriveContextHash = 10054 [(bitcoin_only) = true, (wire_in) = true];
    MessageType_BabylonDerivedContextHash = 10055 [(bitcoin_only) = true, (wire_out) = true];`);
proto += `
enum CanonicalBitcoinNetwork {
    BITCOIN_MAINNET = 0;
    BITCOIN_TESTNET = 1;
    BITCOIN_SIGNET = 2;
    BITCOIN_REGTEST = 3;
}
message BabylonDeriveContextHash {
    repeated uint32 address_n = 1;
    required InputScriptType script_type = 2;
    required bytes app_name = 3;
    required bytes context = 4;
    required CanonicalBitcoinNetwork network = 5;
}
message BabylonDerivedContextHash {
    required bytes secret = 1;
}
`;
fs.writeFileSync(protoPath, proto);
NODE

npx pbjs -t json -p "$DIST_PATH" -o "$DIST_PATH/messages.json" --keep-case "$V1_TMP_PROTO"
cp "$DIST_PATH/messages.json" "$CORE_MESSAGES_DIR/messages.json"

echo "=== Building Protocol V2 messages ==="
SRC_PRO2_ROOT="${PROTOBUF_FIRMWARE_PRO2_DIR:-$REPO_ROOT/submodules/firmware-pro2/sys/protobuf/onekey_protocol}"
SRC_PRO2_LEGACY="$SRC_PRO2_ROOT/legacy"
SRC_PRO2_LATEST="$SRC_PRO2_ROOT/latest"

if [[ ! -d "$SRC_PRO2_LEGACY" || ! -d "$SRC_PRO2_LATEST" ]]; then
    echo "firmware-pro2 protobuf schema is missing"
    exit 1
fi

V2_LEGACY_PROTOS=()
while IFS= read -r proto; do
    V2_LEGACY_PROTOS+=("$SRC_PRO2_LEGACY/$proto")
done < <(node - "$SRC_PRO2_LEGACY" <<'NODE'
const fs = require('fs');
// Match the existing firmware declaration order without depending on host collation.
const key = name => name.replace(/[^a-z0-9]/g, '');
const files = fs.readdirSync(process.argv[2])
  .filter(name => /^messages.*\.proto$/.test(name) && name !== 'messages.proto')
  .sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
process.stdout.write(`${files.join('\n')}\n`);
NODE
)
# The pinned firmware predates the Zcash contract already exported by the SDK.
if [[ ! -f "$SRC_PRO2_LEGACY/messages_zcash.proto" ]]; then
    V2_LEGACY_PROTOS+=("$PARENT_PATH/proto/messages_zcash.proto")
fi
# Keep chain declarations before wire metadata for stable built-in schema signatures.
V2_LEGACY_PROTOS+=("$SRC_PRO2_LEGACY/messages.proto")

{
    echo 'syntax = "proto2";'
    echo 'import "google/protobuf/descriptor.proto";'
    echo ''
    grep -hv \
        -e '^import ' -e '^syntax' -e '^package' -e 'option java_' \
        "${V2_LEGACY_PROTOS[@]}" \
        | sed 's/ hw\.onekey\.messages\.[a-zA-Z_]*\./ /g' \
        | sed 's/ crypto\./ /g' \
        | sed 's/ ethereum_definitions\./ /g' \
        | sed 's/ management\./ /g' \
        | sed 's/^option /\/\/ option /' \
        | grep -v '    reserved '
    echo ''
    echo '// --- Protocol V2 system messages ---'
    grep -hv \
        -e '^import ' -e '^syntax' -e '^package' -e 'option java_' -e '^option ' \
        "$SRC_PRO2_LATEST"/messages*.proto \
        | grep -v '    reserved '
} > "$V2_TMP_PROTO"

# Protocol V2 latest schema defines common request names that also exist in
# legacy chain messages. Keep the legacy definitions and remove the duplicate
# top-level latest declarations before protobufjs parses the flattened schema.
node - "$V2_TMP_PROTO" <<'NODE'
const fs = require('fs');

const protoPath = process.argv[2];
let proto = fs.readFileSync(protoPath, 'utf8');

function removeLastTopLevelMessage(source, name) {
  const pattern = new RegExp(`(^|\\n)message\\s+${name}\\s*\\{`, 'gm');
  const matches = Array.from(source.matchAll(pattern));
  if (matches.length < 2) return source;
  const match = matches[matches.length - 1];
  const start = match.index + (match[1] ? match[1].length : 0);
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        let end = index + 1;
        while (end < source.length && /\\s/.test(source[end])) end += 1;
        return `${source.slice(0, start)}${source.slice(end)}`;
      }
    }
  }
  throw new Error(`Unterminated message block: ${name}`);
}

['Initialize', 'GetFeatures', 'OnekeyGetFeatures', 'Features'].forEach(name => {
  proto = removeLastTopLevelMessage(proto, name);
});

fs.writeFileSync(protoPath, proto);
NODE

npx pbjs -t json -p "$PARENT_PATH" -o "$PACKAGE_ROOT/messages-protocol-v2.json" --keep-case "$V2_TMP_PROTO"
node "$PARENT_PATH/protobuf-zcash.js" "$PACKAGE_ROOT/messages-protocol-v2.json"
node "$PARENT_PATH/protobuf-v2-additions.js" "$PACKAGE_ROOT/messages-protocol-v2.json"
node "$PARENT_PATH/protobuf-totp.js" "$PACKAGE_ROOT/messages-protocol-v2.json"
cp "$PACKAGE_ROOT/messages-protocol-v2.json" "$CORE_MESSAGES_DIR/messages-protocol-v2.json"

echo "generating type definitions for: $LANG"
cd "$PARENT_PATH"
node ./protobuf-types.js "$LANG"

yarn --cwd "$PACKAGE_ROOT" prettier --write "$DIST_PATH/messages.json"
yarn --cwd "$PACKAGE_ROOT" prettier --write "$CORE_MESSAGES_DIR/messages.json"
yarn --cwd "$PACKAGE_ROOT" prettier --write "$PACKAGE_ROOT/messages-protocol-v2.json"
yarn --cwd "$PACKAGE_ROOT" prettier --write "$CORE_MESSAGES_DIR/messages-protocol-v2.json"
yarn --cwd "$PACKAGE_ROOT" prettier --write "$PACKAGE_ROOT/src/types/messages.ts"
