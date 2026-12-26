import test from "node:test";
import assert from "node:assert/strict";
import { computeTotp, isValidSecret, mergeAccounts, parseOtpauthUri, toAccount } from "../src/utils/totpClient.ts";

const S = "JBSWY3DPEHPK3PXP";

test("otpauth links keep every setting", () => {
  const a = parseOtpauthUri(`otpauth://totp/GitHub%3Ame@x.com?secret=${S}&issuer=GitHub&digits=8&period=60&algorithm=SHA256`);
  assert.deepEqual([a.issuer, a.name, a.digits, a.period, a.algorithm, a.otpType], ["GitHub", "me@x.com", 8, 60, "SHA256", "TOTP"]);
});

test("otpauth names have no stray slash", () => {
  const a = parseOtpauthUri(`otpauth://totp/GitHub:me@x.com?secret=${S}`);
  assert.deepEqual([a.issuer, a.name, a.digits, a.period, a.algorithm], ["GitHub", "me@x.com", 6, 30, "SHA1"]);
  const b = parseOtpauthUri(`otpauth://totp/me@x.com?secret=${S}&issuer=100%25%20Co`);
  assert.deepEqual([b.issuer, b.name], ["100% Co", "me@x.com"]);
});

test("otpauth rejects what can't work and flags HOTP", () => {
  assert.equal(parseOtpauthUri(`otpauth://hotp/X:me?secret=${S}&counter=1`).otpType, "HOTP");
  for (const bad of ["https://example.com", "otpauth://totp/X:me", "otpauth://totp/X:me?secret=0189",
    `otpauth://totp/X?secret=${S}&period=0`, `otpauth://totp/X?secret=${S}&algorithm=MD5`])
    assert.throws(() => parseOtpauthUri(bad), bad);
});

test("secrets", () => {
  assert.ok(isValidSecret("jbsw y3dp-ehpk 3pxp"));
  for (const bad of ["", "A", "hello1", "0OIL"]) assert.ok(!isValidSecret(bad), bad);
});

test("merge skips repeats but never loses a new secret", () => {
  const acc = (secret, id) => toAccount({ issuer: "GitHub", name: "me", secret, id });
  const old = [acc(S, "a")];
  const r = mergeAccounts(old, [acc(S.toLowerCase(), "b"), acc("GEZDGNBVGY3TQOJQ", "a")]);
  assert.deepEqual([r.added, r.skipped, r.accounts.length], [1, 1, 2]);
  assert.equal(new Set(r.accounts.map((a) => a.id)).size, 2);
  assert.ok(r.accounts.includes(old[0]));
});

test("backup entries with missing fields are cleaned", () => {
  const a = toAccount({ secret: S });
  assert.deepEqual([a.issuer, a.name, a.digits, a.period], ["Service", "Account", 6, 30]);
  for (const bad of [null, {}, { secret: 5 }, { secret: S, digits: 99 }]) assert.throws(() => toAccount(bad));
});

test("a 60s SHA256 account gives the RFC 6238 code", async () => {
  // RFC secret for SHA256; t=118 with period 60 is the same counter (1) as the RFC's t=59 with period 30
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";
  const r = await computeTotp(secret, "SHA256", 8, 60, 118);
  assert.deepEqual([r.code, r.secondsRemaining], ["46119246", 2]);
});
