import { expect, test } from "bun:test";
import { PaymentNonceReplayGuard } from "../src/nonce-guard.js";
import { harness, signature } from "./helpers.js";

test("clock rollback before settlement does not reopen a consumed payment", async () => {
  const originalNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const { app, events } = harness({
      nonceGuard: new PaymentNonceReplayGuard({ consumedTtlMs: 100 }),
      upstream: async () => {
        // 模拟验证后、结算开始前校正系统时钟，不进行真实付款。
        now = 900;
        return Response.json({ result: "local simulated response" });
      },
    });
    const headers = { "PAYMENT-SIGNATURE": await signature(app) };
    const first = await app.request("/v1/echo", { headers });
    expect(first.status).toBe(200);
    expect(first.headers.has("payment-response")).toBe(true);
    expect(events).toEqual(["verify", "upstream", "settle"]);

    now = 1001;
    const replay = await app.request("/v1/echo", { headers });
    expect({
      status: replay.status,
      body: await replay.json(),
      events,
    }).toEqual({
      status: 402,
      body: {
        error: "payment_nonce_replay_detected",
        message: "Payment nonce already consumed or currently in-flight",
      },
      events: ["verify", "upstream", "settle"],
    });
  } finally {
    Date.now = originalNow;
  }
});
