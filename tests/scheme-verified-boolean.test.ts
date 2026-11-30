import { test, expect } from "bun:test";
import { Hono } from "hono";
import { createSchemeValidator } from "../src/middleware/scheme-validator.js";

test.each(["false", "true", 1, {}, []])(
  "required verification rejects a non-boolean flag %j",
  async (flag) => {
    const app = new Hono();
    app.use(
      "*",
      createSchemeValidator(
        {
          acceptedSchemes: ["exact"],
          minAmountUsd: 1,
          facilitatorRequired: true,
        },
        () => ({
          scheme: "exact",
          amountUsd: 1,
          facilitatorVerified: flag as unknown as boolean,
        }),
      ),
    );
    app.get("/", (c) => c.text("accepted"));
    const response = await app.request("http://localhost/");
    expect(response.status).toBe(402);
    expect((await response.json()).error).toBe("payment_policy_not_satisfied");
  },
);

test("boolean verification and an optional facilitator retain their intended behavior", async () => {
  for (const [required, verified, status] of [
    [true, true, 200],
    [true, false, 402],
    [false, false, 200],
  ] as const) {
    const app = new Hono();
    app.use(
      "*",
      createSchemeValidator(
        {
          acceptedSchemes: ["exact"],
          minAmountUsd: 1,
          facilitatorRequired: required,
        },
        () => ({
          scheme: "exact",
          amountUsd: 1,
          facilitatorVerified: verified,
        }),
      ),
    );
    app.get("/", (c) => c.text("accepted"));
    expect((await app.request("http://localhost/")).status).toBe(status);
  }
});
