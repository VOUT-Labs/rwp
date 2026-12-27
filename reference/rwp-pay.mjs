const referenceId = /^[A-Za-z0-9._:-]{1,64}$/;
const operationId = /^[A-Za-z0-9._:-]{1,128}$/;
const assetId = /^(?:btc|contract:[A-Za-z0-9_~]{8}(?:-[A-Za-z0-9_~]{7}){5})$/;
const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function validAddress(value) {
  if (typeof value !== "string" || !/^(?:tvra|vra)1q[qpzr][qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38}$/.test(value)) return false;
  const [hrp, data] = value.split("1");
  const groups = [...data].map(char => alphabet.indexOf(char));
  if ((groups[33] & 3) !== 0) return false;
  const codes = [...hrp].map(char => char.charCodeAt(0));
  let sum = 1;
  for (const group of [...codes.map(x => x >>> 5), 0, ...codes.map(x => x & 31), ...groups]) {
    const high = sum >>> 25;
    sum = ((sum & 0x1ffffff) << 5) ^ group;
    for (let i = 0; i < generator.length; i++) if (high & (1 << i)) sum ^= generator[i];
  }
  return sum === 0x2bc830a3;
}

export function parsePayHeader(header) {
  if (typeof header !== "string" || !header.length || /[^\x20-\x7e]/.test(header)) return null;
  const fields = new Map();
  const pair = / *([a-zA-Z][a-zA-Z0-9_-]*) *= *(?:"((?:[^"\\]|\\["\\])*)"|([a-zA-Z0-9._:-]+)) *(,|$)/y;
  while (pair.lastIndex < header.length) {
    const match = pair.exec(header);
    if (!match) return null;
    const [, key, quoted, bare, comma] = match;
    if (fields.has(key) || (comma && pair.lastIndex === header.length)) return null;
    if (key === "v" || key === "expires") {
      if (bare === undefined || !/^[1-9][0-9]*$/.test(bare) || !Number.isSafeInteger(Number(bare))) return null;
      fields.set(key, Number(bare));
    } else {
      fields.set(key, quoted?.replace(/\\(["\\])/g, "$1"));
    }
  }
  const { v, address, asset, amount, reference, expires, memo } = Object.fromEntries(fields);
  if (v !== 1 || expires === undefined || !validAddress(address)) return null;
  if (!assetId.test(asset) || !/^[1-9][0-9]{0,77}$/.test(amount)) return null;
  if (typeof reference !== "string" || !referenceId.test(reference)) return null;
  if (fields.has("memo") && (!memo || memo.length > 80)) return null;
  return { v, address, asset, amount, reference, expires, ...(memo ? { memo } : {}) };
}

export function formatPaymentHeader({ reference, operation }) {
  if (typeof reference !== "string" || !referenceId.test(reference) ||
      typeof operation !== "string" || !operationId.test(operation)) throw new TypeError("Invalid RWP payment identifier");
  return 'v=1, reference="' + reference + '", operation="' + operation + '"';
}
