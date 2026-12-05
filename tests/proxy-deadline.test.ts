import { afterAll, expect, test } from "bun:test";
import { createApp, KITE_NETWORKS, loadConfig } from "../src/index.js";

// 仅测试公开网关入口和模拟 facilitator；任何意外外部网络请求都应失败。
const originalFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("External fetch is prohibited in proxy deadline fixtures");
}) as unknown as typeof fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function gateway(
  upstream: (request: Request) => Promise<Response>,
  timeoutMs = 20,
  settles = true,
) {
  const events: string[] = [];
  const config = loadConfig({
    PAY_TO: "0x1234567890123456789012345678901234567890",
    UPSTREAM_URL: "https://upstream.example",
    KITE_NETWORK: "testnet",
    UPSTREAM_TIMEOUT_MS: String(timeoutMs),
    LOG_ENABLED: "false",
  });
  const app = createApp(config, {
    facilitator: {
      getSupported: async () => ({
        kinds: Object.values(KITE_NETWORKS).map((chain) => ({
          x402Version: 2,
          scheme: "exact",
          network: chain.network,
        })),
        extensions: [],
        signers: {},
      }),
      verify: async (payment) => {
        events.push("verify");
        return payment.payload.signature === "0xfixture"
          ? {
              isValid: true,
              payer: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
            }
          : { isValid: false, invalidReason: "invalid_signature" };
      },
      settle: async () => {
        events.push("settle");
        return {
          success: settles,
          transaction: settles ? "0xmock-not-on-chain" : "",
          network: config.chain.network,
          ...(settles ? {} : { errorReason: "settlement_failed" }),
        };
      },
    },
    fetchUpstream: (request) => {
      events.push("upstream");
      return upstream(request);
    },
  });
  async function paymentHeader(valid = true) {
    const challenge = await app.request("/v1/echo");
    expect(challenge.status).toBe(402);
    const payment = JSON.parse(
      Buffer.from(
        challenge.headers.get("payment-required")!,
        "base64",
      ).toString(),
    );
    return Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: payment.accepts[0],
        payload: {
          signature: valid ? "0xfixture" : "0xinvalid-fixture",
          authorization: {
            from: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
            to: config.payTo,
            value: payment.accepts[0].amount,
            validAfter: "0",
            validBefore: "9999999999",
            nonce: `0x${"00".repeat(32)}`,
          },
        },
      }),
    ).toString("base64");
  }
  return { app, events, paymentHeader };
}

// 观察超时仅防止旧代码挂死整个测试；最终总会释放回调并回收观察计时器。
async function observe<T>(promise: T | Promise<T>) {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      Promise.resolve(promise).then((value) => ({
        state: "returned" as const,
        value,
      })),
      new Promise<{ state: "pending" }>((resolve) => {
        timer = setTimeout(() => resolve({ state: "pending" }), 250);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function ignoredTransport(mode: "timeout" | "client abort") {
  const transport = deferred<Response>();
  const started = deferred<AbortSignal>();
  const aborted = deferred<void>();
  let cancelled = 0;
  const { app, events, paymentHeader } = gateway(
    (request) => {
      request.signal.addEventListener("abort", () => aborted.resolve(), {
        once: true,
      });
      started.resolve(request.signal);
      return transport.promise;
    },
    mode === "timeout" ? 20 : 1000,
  );
  const controller = new AbortController();
  const result = app.request("/v1/echo", {
    signal: controller.signal,
    headers: { "payment-signature": await paymentHeader() },
  });
  await started.promise;
  if (mode === "client abort") controller.abort("fixture-private-reason");
  await aborted.promise;
  const observed = await observe(result);
  // 正文不主动产生数据，迟到响应只能取消，不能读取后进入结算。
  transport.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
    ),
  );
  const final = await result;
  await Promise.resolve();
  await Promise.resolve();
  expect(observed.state).toBe("returned");
  expect(final.status).toBe(504);
  expect(await final.json()).toEqual({ error: "upstream_timeout_or_abort" });
  expect(events).toEqual(["verify", "upstream"]);
  expect(cancelled).toBe(1);
}

test("proxy response wait ends on timeout even when transport ignores abort", () =>
  ignoredTransport("timeout"));
test("proxy response wait ends on client abort even when transport ignores abort", () =>
  ignoredTransport("client abort"));

test("proxy response wait skips an already aborted transport", async () => {
  const { app, events, paymentHeader } = gateway(async () =>
    Response.json({ ok: true }),
  );
  const controller = new AbortController();
  controller.abort("fixture-private-reason");
  const response = await app.request("/v1/echo", {
    signal: controller.signal,
    headers: { "payment-signature": await paymentHeader() },
  });
  expect(response.status).toBe(504);
  expect(events).toEqual(["verify"]);
});

test("proxy response wait completes before a late transport rejection", async () => {
  const transport = deferred<Response>();
  const aborted = deferred<void>();
  const { app, events, paymentHeader } = gateway((request) => {
    request.signal.addEventListener("abort", () => aborted.resolve(), {
      once: true,
    });
    return transport.promise;
  });
  const result = app.request("/v1/echo", {
    headers: { "payment-signature": await paymentHeader() },
  });
  await aborted.promise;
  const observed = await observe(result);
  transport.reject(new Error("fixture-private-upstream-error"));
  const response = await result;
  await Promise.resolve();
  expect(observed.state).toBe("returned");
  expect(response.status).toBe(504);
  expect(await response.json()).toEqual({ error: "upstream_timeout_or_abort" });
  expect(events).toEqual(["verify", "upstream"]);
});

test("proxy response wait retains missing and invalid payment gates", async () => {
  const { app, events, paymentHeader } = gateway(async () =>
    Response.json({ ok: true }),
  );
  const header = await paymentHeader(false);
  expect(events).toEqual([]);
  const invalid = await app.request("/v1/echo", {
    headers: { "payment-signature": header },
  });
  expect(invalid.status).toBe(402);
  expect(events).toEqual(["verify"]);
});

test("proxy response wait retains success and upstream or settlement failure ordering", async () => {
  for (const mode of [
    "success",
    "not modified",
    "upstream error",
    "sync throw",
    "settlement error",
  ] as const) {
    const { app, events, paymentHeader } = gateway(
      () => {
        if (mode === "sync throw")
          throw new Error("fixture-private-upstream-error");
        return Promise.resolve(
          mode === "not modified"
            ? new Response(null, { status: 304 })
            : Response.json(
                { ok: true },
                { status: mode === "upstream error" ? 500 : 200 },
              ),
        );
      },
      1000,
      mode !== "settlement error",
    );
    const response = await app.request("/v1/echo", {
      headers: { "payment-signature": await paymentHeader() },
    });
    expect(response.status).toBe(
      mode === "success"
        ? 200
        : mode === "not modified"
          ? 304
          : mode === "upstream error"
            ? 500
            : mode === "settlement error"
              ? 402
              : 502,
    );
    expect(events).toEqual(
      mode === "upstream error" || mode === "sync throw"
        ? ["verify", "upstream"]
        : ["verify", "upstream", "settle"],
    );
    expect(await response.text()).not.toContain("fixture-private");
  }
});
