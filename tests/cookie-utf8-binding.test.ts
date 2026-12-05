import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { SignedCookieManager } from "../src/index.js";

const secret = "synthetic-cookie-secret-for-offline-tests-only";
const malformed = [
  "\ud800",
  "\udbff",
  "\udc00",
  "\udfff",
  "start\ud800end",
  "start\udc00end",
  "\ud800\ud800",
  "\udc00\udfff",
];
const manager = () => new SignedCookieManager(secret);

test("cookie UTF-8 binding rejects signing ill-formed UTF-16 values", () => {
  // 先执行所有样本，再断言；原版首个失败不能掩盖其他实际调用。
  const results = malformed.map((value) => {
    try {
      manager().sign(value);
      return "accepted";
    } catch (error) {
      return error instanceof Error ? error.message : "unknown";
    }
  });
  expect(results).toEqual(
    malformed.map(() => "Cookie value must be well-formed Unicode"),
  );
});

test("cookie UTF-8 binding rejects surrogate substitutions with an unchanged MAC", () => {
  const signer = manager();
  const issued = signer.sign("account-\ufffd");
  const replacements = ["\ud800", "\udbff", "\udc00", "\udfff"];
  const results = replacements.map((value) => {
    const altered = issued.replace("\ufffd", value);
    expect(altered).not.toBe(issued);
    expect(Buffer.from(altered).equals(Buffer.from(issued))).toBe(true);
    return signer.verify(altered);
  });
  expect(results).toEqual(replacements.map(() => null));
  expect(signer.verify(issued)).toBe("account-\ufffd");
});

test("cookie UTF-8 binding rejects legacy MACs over ill-formed values", () => {
  const signer = manager();
  const results = malformed.map((value) => {
    const mac = createHmac("sha256", secret).update(value).digest("base64url");
    return signer.verify(`${value}.${mac}`);
  });
  expect(results).toEqual(malformed.map(() => null));
});

test("cookie UTF-8 binding preserves exact well-formed Unicode without normalization", () => {
  const signer = manager();
  for (const value of ["account", "雪🍃", "account-\ufffd", "é", "e\u0301"]) {
    expect(signer.verify(signer.sign(value))).toBe(value);
  }
  expect(signer.sign("é")).not.toBe(signer.sign("e\u0301"));
  expect(signer.verify(signer.sign("é").replace("é", "e\u0301"))).toBeNull();
});

test("cookie UTF-8 binding still rejects ordinary tampering and another secret", () => {
  const signer = manager();
  const issued = signer.sign("account");
  expect(signer.verify(issued.replace("account", "another"))).toBeNull();
  expect(signer.verify(issued.slice(0, -1) + "!")).toBeNull();
  expect(signer.verify("missing-separator")).toBeNull();
  expect(signer.verify("account.short")).toBeNull();
  expect(
    new SignedCookieManager("another-synthetic-cookie-secret-for-tests").verify(
      issued,
    ),
  ).toBeNull();
});

test("cookie UTF-8 binding preserves empty and dotted values and the legacy token format", () => {
  const signer = manager();
  for (const value of ["", ".", "value.with.dots", "雪.🍃"]) {
    const mac = createHmac("sha256", secret).update(value).digest("base64url");
    const token = `${value}.${mac}`;
    expect(signer.sign(value)).toBe(token);
    expect(signer.verify(token)).toBe(value);
  }
});
