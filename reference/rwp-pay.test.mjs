import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatPaymentHeader, parsePayHeader } from "./rwp-pay.mjs";

const vectors = JSON.parse(readFileSync(new URL("../rwp-pay-vectors.json", import.meta.url), "utf8"));
for (const { name, header, value } of vectors.challenges) {
  test(name, () => assert.deepEqual(parsePayHeader(header), value));
}
for (const { name, header, value } of vectors.payments) {
  test(name, () => {
    if (header === null) assert.throws(() => formatPaymentHeader(value), TypeError);
    else assert.equal(formatPaymentHeader(value), header);
  });
}
test("each required parameter must occur exactly once", () => {
  const pairs = vectors.challenges[0].header.split(", ");
  for (const pair of pairs) {
    assert.equal(parsePayHeader(pairs.filter(field => field !== pair).join(", ")), null);
    assert.equal(parsePayHeader([...pairs, pair].join(", ")), null);
  }
});
test("malformed input cannot be extended into a valid challenge", () => {
  const base = vectors.challenges[0].header;
  for (const tail of [",", ", memo=unquoted", ', memo="broken', ", k=a b", "\r\nInjected: yes", ', memo="' + "x".repeat(81) + '"']) {
    assert.equal(parsePayHeader(base + tail), null);
  }
});
