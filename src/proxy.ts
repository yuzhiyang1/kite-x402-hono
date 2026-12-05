import type { Config } from "./config.js";

export type FetchUpstream = (request: Request) => Promise<Response>;

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;

const blocked = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "host",
  "content-length",
  "proxy-authorization",
  "proxy-authenticate",
  "payment-signature",
  "payment-required",
  "payment-response",
  "x-payment",
  "x-payment-response",
  "x-payment-required",
  "cookie",
  "set-cookie",
  "authorization",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);

export function cleanHeaders(source: Headers, authHeader: string): Headers {
  const headers = new Headers(source);
  // Headers 的键已转小写；配置名称也须按 HTTP 大小写无关规则比较，避免透传调用方认证值。
  const normalizedAuthHeader = authHeader.toLowerCase();
  const connectionTokens = (headers.get("connection") ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase());
  for (const key of [...headers.keys()]) {
    if (
      blocked.has(key) ||
      (key === "x-request-id" &&
        !REQUEST_ID_PATTERN.test(headers.get(key) ?? "")) ||
      key === normalizedAuthHeader ||
      connectionTokens.includes(key) ||
      key.startsWith("x402-") ||
      key.startsWith("access-control-")
    )
      headers.delete(key);
  }
  return headers;
}

// 内部错误类型让不同读取阶段识别同一种正文超限，避免把所有读取失败都计为超限。
export class BodyTooLarge extends Error {}

export async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new RangeError("Invalid read limit");
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  let completed = false;
  let cancelled = false;
  let resolveAborted: (() => void) | undefined;
  const ABORTED = Symbol("aborted");
  const aborted = signal
    ? new Promise<typeof ABORTED>((resolve) => {
        resolveAborted = () => resolve(ABORTED);
      })
    : undefined;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    resolveAborted?.();
    // Cleanup belongs to the stream producer and must not replace the read diagnostic.
    try {
      void reader.cancel()?.catch(() => {});
    } catch {
      /* best effort */
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const readPromise = reader.read();
      if (aborted) void readPromise.catch(() => {});
      const step = aborted
        ? await Promise.race([readPromise, aborted])
        : await readPromise;
      if (step === ABORTED) {
        signal!.throwIfAborted();
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const { done, value } = step;
      signal?.throwIfAborted();
      if (done) {
        completed = true;
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        throw new BodyTooLarge();
      }
      // 生产者可能复用缓冲区；消费时复制字节，且不能使用 Buffer.slice 的共享视图。
      chunks.push(new Uint8Array(value));
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!completed) cancel();
    try {
      reader.releaseLock();
    } catch {
      /* best effort */
    }
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** 取消信号同时约束网关等待；传输实现仍负责停止自己的底层 I/O。 */
async function fetchAbortable(
  request: Request,
  fetchUpstream: FetchUpstream,
): Promise<Response> {
  const { signal } = request;
  signal.throwIfAborted();
  let rejectAborted!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAborted = reject;
  });
  const onAbort = () => rejectAborted(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    // 先安装竞速的拒绝处理器，再调用可同步抛错或触发取消的自定义回调。
    const pending = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return fetchUpstream(request);
      })
      .then((response) => {
        if (signal.aborted) {
          // 调用方已收到超时；迟到正文不得继续读取或进入结算，也不等待清理完成。
          try {
            void response.body?.cancel().catch(() => {});
          } catch {
            /* best effort */
          }
          signal.throwIfAborted();
        }
        return response;
      });
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function proxy(
  request: Request,
  config: Config,
  fetchUpstream: FetchUpstream,
  onRequestTooLarge?: () => void,
): Promise<Response> {
  const incoming = new URL(request.url);
  // Assign pathname rather than resolving user input: //host must never replace the configured origin.
  const target = new URL(config.upstream);
  target.pathname = incoming.pathname.slice(3) || "/";
  target.search = incoming.search;
  const headers = cleanHeaders(request.headers, config.authHeader);
  headers.set("accept-encoding", "identity");
  if (config.authValue) headers.set(config.authHeader, config.authValue);
  let body: Uint8Array<ArrayBuffer> | undefined;
  const bodyController = new AbortController();
  const onBodyAbort = () => bodyController.abort(request.signal.reason);
  request.signal.addEventListener("abort", onBodyAbort, { once: true });
  if (request.signal.aborted) bodyController.abort(request.signal.reason);
  const bodyTimer = setTimeout(
    () =>
      bodyController.abort(
        new DOMException("The operation timed out.", "TimeoutError"),
      ),
    config.timeoutMs,
  );
  try {
    if (!["GET", "HEAD"].includes(request.method))
      body = await readLimited(
        request.body,
        config.maxBodyBytes,
        bodyController.signal,
      );
  } catch (error) {
    if (bodyController.signal.aborted)
      return Response.json(
        { error: "request_timeout_or_abort" },
        { status: 408 },
      );
    if (error instanceof BodyTooLarge) {
      onRequestTooLarge?.();
      return Response.json({ error: "request_too_large" }, { status: 413 });
    }
    return Response.json({ error: "invalid_request_body" }, { status: 400 });
  } finally {
    clearTimeout(bodyTimer);
    request.signal.removeEventListener("abort", onBodyAbort);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const upstream = await fetchAbortable(
      new Request(target, {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
        signal: controller.signal,
        redirect: "manual",
      }),
      fetchUpstream,
    );
    // Only 304 is a supported non-2xx success; refuse other 3xx without settlement.
    // Never follow redirects with the injected credential.
    if (
      upstream.status >= 300 &&
      upstream.status < 400 &&
      upstream.status !== 304
    ) {
      try {
        void upstream.body?.cancel()?.catch(() => {});
      } catch {
        /* best effort */
      }
      return Response.json(
        { error: "upstream_redirect_refused" },
        { status: 502 },
      );
    }
    const bytes = await readLimited(
      upstream.body,
      config.maxBodyBytes,
      controller.signal,
    );
    const responseHeaders = cleanHeaders(upstream.headers, config.authHeader);
    responseHeaders.delete("content-encoding");
    responseHeaders.set("cache-control", "no-store");
    return new Response(
      request.method === "HEAD" || [204, 205, 304].includes(upstream.status)
        ? null
        : bytes,
      { status: upstream.status, headers: responseHeaders },
    );
  } catch (error) {
    const timeout = controller.signal.aborted;
    return Response.json(
      {
        error: timeout
          ? "upstream_timeout_or_abort"
          : error instanceof BodyTooLarge
            ? "upstream_response_too_large"
            : "upstream_unavailable",
      },
      { status: timeout ? 504 : 502 },
    );
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onAbort);
  }
}
