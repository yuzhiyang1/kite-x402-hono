import { expect, test } from "bun:test";
import { PaymentNonceReplayGuard } from "../src/nonce-guard.js";

test("direct commit retains a full window after a previously observed time", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  guard.check("observer", "other", 100);
  guard.commit("payer", "nonce", 50);
  expect(guard.check("payer", "nonce", 101)).toBe("CONSUMED");
  expect(guard.acquire("payer", "nonce", 109)).toBe(false);
  expect(guard.acquire("payer", "nonce", 110)).toBe(true);
});

test("owner commit cannot shorten retention when the clock rewinds in flight", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  const lease = guard.reserve("payer", "nonce", 100)!;
  lease.commit(50);
  expect(guard.check("payer", "nonce", 101)).toBe("CONSUMED");
  expect(guard.check("payer", "nonce", 109)).toBe("CONSUMED");
  expect(guard.check("payer", "nonce", 110)).toBe("AVAILABLE");
});

test("an expiry observed through check cannot become consumed again", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  guard.commit("payer", "nonce", 0);
  expect(guard.check("payer", "nonce", 10)).toBe("AVAILABLE");
  expect(guard.check("payer", "nonce", 1)).toBe("AVAILABLE");
});

test("size advances the same clock used for later consumption", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  expect(guard.size(100)).toBe(0);
  guard.commit("payer", "nonce", 50);
  expect(guard.check("payer", "nonce", 101)).toBe("CONSUMED");
});

test("a released reservation still supplies an observed time to later commits", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  const observer = guard.reserve("observer", "other", 100)!;
  observer.release();
  guard.commit("payer", "nonce", 50);
  expect(guard.check("payer", "nonce", 101)).toBe("CONSUMED");
});

test("clearing records does not rewind the clock for subsequent consumption", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  guard.check("observer", "other", 100);
  guard.clear();
  guard.commit("payer", "nonce", 50);
  expect(guard.check("payer", "nonce", 101)).toBe("CONSUMED");
});

test("a stale owner cannot advance time or consume a replacement reservation", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  const old = guard.reserve("payer", "nonce", 0)!;
  old.release();
  const current = guard.reserve("payer", "nonce", 1)!;
  old.commit(1000);
  current.commit(5);
  expect(guard.check("payer", "nonce", 14)).toBe("CONSUMED");
  expect(guard.check("payer", "nonce", 15)).toBe("AVAILABLE");
});

test("invalid observations leave the last valid time and owner unchanged", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  const lease = guard.reserve("payer", "nonce", 100)!;
  expect(() => guard.check("observer", "other", Infinity)).toThrow("finite");
  lease.commit(100);
  expect(guard.check("payer", "nonce", 109)).toBe("CONSUMED");
  expect(guard.check("payer", "nonce", 110)).toBe("AVAILABLE");
});

test("finite fractional and negative clocks preserve the exact deadline", () => {
  const guard = new PaymentNonceReplayGuard({ consumedTtlMs: 10 });
  guard.commit("payer", "nonce", -1.5);
  expect(guard.check("payer", "nonce", 8.49)).toBe("CONSUMED");
  expect(guard.check("payer", "nonce", 8.5)).toBe("AVAILABLE");
});
