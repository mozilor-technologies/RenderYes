/**
 * Adapts the fetch-standard handler to `node:http`.
 *
 * Separate entry point (`@renderyes/server/node`) because this is the one
 * file in the package that imports Node types. Keeping it out of the main entry
 * means a Workers or Deno host never pulls `@types/node` in, and never sees
 * Node's ambient globals widen types it does not have.
 *
 * Deliberately not a framework adapter. Express, Fastify, and Koa all accept a
 * `(req, res)` function, so this covers them too via
 * `app.use(toNodeHandler(handler))` — but only if the framework's own body
 * parser has not already consumed the stream. See `readBody`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Builds a fetch `Request` from a node:http request.
 *
 * The URL needs an absolute base because `Request` requires one, and
 * `request.url` from node:http is path-only. The `Host` header supplies it —
 * and is safe here because nothing downstream authenticates or redirects on
 * the basis of it; the handler reads only `pathname` and `searchParams`.
 */
/** The connection's address for each `Request` this adapter built. */
const remoteAddresses = new WeakMap<Request, string>();

/**
 * The network address of the connection a `Request` arrived on, for requests
 * that came through `toNodeHandler`. Undefined for any other `Request`,
 * including a copy made with `new Request(request)`.
 *
 * This is the address of whatever connected to this process. Behind a proxy
 * or load balancer that is the proxy, and the visitor's address is in the
 * header the proxy sets: read that header instead, and only when the
 * connection itself comes from a proxy you trust. Unlike a header, this value
 * cannot be set by the client.
 */
export function remoteAddressOf(request: Request): string | undefined {
  return remoteAddresses.get(request);
}

function toFetchRequest(request: IncomingMessage, signal: AbortSignal): Request {
  const host = request.headers.host ?? "localhost";
  const scheme = "encrypted" in request.socket && request.socket.encrypted ? "https" : "http";
  const url = new URL(request.url ?? "/", `${scheme}://${host}`);

  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    // `set-cookie` is the only header Node gives as an array. Joining the rest
    // with ", " is what the HTTP spec says a repeated header means.
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else {
      headers.set(key, value);
    }
  }

  const method = request.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";

  const built = new Request(url, {
    method,
    headers,
    // Aborted when the client goes away before the response has finished, so a
    // handler holding a long stream open (server-sent events) can stop.
    signal,
    ...(hasBody
      ? {
          // Streamed rather than buffered, so the handler's own size cap can
          // reject an oversized body without this adapter having first read all
          // of it into memory — which would make that cap decorative.
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              request.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
              request.on("end", () => controller.close());
              request.on("error", (error) => controller.error(error));
            },
            cancel() {
              request.destroy();
            },
          }),
          // Required by undici whenever `body` is a stream, and has no meaning
          // beyond that here.
          duplex: "half",
        }
      : {}),
  } as RequestInit);
  if (request.socket.remoteAddress) remoteAddresses.set(built, request.socket.remoteAddress);
  return built;
}

/**
 * Wraps a fetch handler as a `node:http` request listener.
 *
 * ```ts
 * import { createServer } from "node:http";
 * createServer(toNodeHandler(createViewHttpHandler(server, { requireAdmin }))).listen(4200);
 * ```
 *
 * Mounting under a framework that has already parsed the body (Express with
 * `express.json()`) will hang: the stream this reads from is empty by then, so
 * the handler sees no body. Mount this *before* any body parser, or scope the
 * parser to other paths.
 *
 * When the client disconnects before the response has finished, the response
 * body is cancelled and `request.signal` aborts. Without that, a stream that
 * never ends on its own (a server-sent event feed) was read for the life of
 * the process: its timers and subscriptions were never released, one more for
 * every tab that had ever been closed.
 */
export function toNodeHandler(
  handler: (request: Request) => Promise<Response>,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    const gone = new AbortController();
    let finished = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    // "close" also follows a normal end; only a close before that is the client leaving.
    response.on("close", () => {
      if (finished) return;
      gone.abort();
      // Resolves the pending read below with `done`, and runs the stream's own `cancel`.
      void reader?.cancel().catch(() => {});
    });

    void (async () => {
      try {
        const fetchResponse = await handler(toFetchRequest(request, gone.signal));
        if (gone.signal.aborted) {
          // The client left while the handler was still working: nothing to send,
          // and a body nobody will read must be released, not left open.
          void fetchResponse.body?.cancel().catch(() => {});
          return;
        }

        const headers: Record<string, string | string[]> = {};
        fetchResponse.headers.forEach((value, key) => {
          headers[key] = value;
        });
        // `Headers.forEach` collapses repeated `set-cookie` into one
        // comma-joined string, which browsers then parse as a single malformed
        // cookie. `getSetCookie` is the only way back to the individual values.
        const setCookie = fetchResponse.headers.getSetCookie?.() ?? [];
        if (setCookie.length > 0) headers["set-cookie"] = setCookie;

        response.writeHead(fetchResponse.status, headers);
        if (fetchResponse.body) {
          reader = fetchResponse.body.getReader();
          // The client may have left between the check above and here.
          if (gone.signal.aborted) void reader.cancel().catch(() => {});
          for (;;) {
            const { done, value } = await reader.read();
            if (done || gone.signal.aborted) break;
            response.write(value);
          }
        }
        finished = true;
        response.end();
      } catch (error) {
        // A handler that stopped because the client left has not failed, and
        // there is no one to answer.
        if (gone.signal.aborted) return;
        // Reaching here means the handler itself threw, which it is written not
        // to — every expected failure already becomes a Response. So this is a
        // real fault, and the body says nothing about it.
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        }
        response.end(JSON.stringify({ ok: false, error: "Internal error." }));
        console.error("RenderYes handler failed:", error);
      }
    })();
  };
}
