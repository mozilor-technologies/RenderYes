import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";

import { remoteAddressOf, toNodeHandler } from "../dist/node.js";

/** Starts a node:http server on a free port for one handler. */
async function serve(handler) {
  const server = createServer(toNodeHandler(handler));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Opens a GET and resolves once the first bytes of the body have arrived. */
function open(port, path = "/") {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path }, (res) => {
      res.once("data", () => resolve({ req, res }));
    });
    req.on("error", reject);
    req.end();
  });
}

const until = async (check, what) => {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("a client that disconnects ends a stream that would never end on its own", async () => {
  let cancelled = 0;
  let aborted = 0;
  let ticks = 0;
  const { port, close } = await serve(async (request) => {
    request.signal.addEventListener("abort", () => aborted++);
    let timer;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(": listening\n\n"));
          // Stands in for a server-sent event feed's keep-alive.
          timer = setInterval(() => {
            ticks++;
            controller.enqueue(encoder.encode(": ping\n\n"));
          }, 5);
        },
        cancel() {
          cancelled++;
          clearInterval(timer);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const { req } = await open(port);
    assert.equal(cancelled, 0, "open while the client is there");
    req.destroy();
    await until(() => cancelled === 1, "the stream to be cancelled");
    await until(() => aborted === 1, "request.signal to abort");
    const after = ticks;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(ticks, after, "the stream's timer has stopped");
    assert.equal(cancelled, 1, "cancelled once");
  } finally {
    await close();
  }
});

test("a response that ends on its own is not cancelled, and its request is not aborted", async () => {
  let cancelled = 0;
  let aborted = 0;
  const { port, close } = await serve(async (request) => {
    request.signal.addEventListener("abort", () => aborted++);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
          controller.close();
        },
        cancel() {
          cancelled++;
        },
      }),
    );
  });
  try {
    const body = await new Promise((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port, path: "/" }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve(text));
      })
        .on("error", reject)
        .end();
    });
    assert.equal(body, "hello");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual([cancelled, aborted], [0, 0]);
  } finally {
    await close();
  }
});

test("a client that leaves while the handler is still working gets no body opened for it", async () => {
  let release;
  let cancelled = 0;
  let aborted = 0;
  let errors = 0;
  const realError = console.error;
  console.error = () => errors++;
  const { port, close } = await serve(async (request) => {
    request.signal.addEventListener("abort", () => aborted++);
    await new Promise((resolve) => (release = resolve));
    return new Response(
      new ReadableStream({
        start() {},
        cancel() {
          cancelled++;
        },
      }),
    );
  });
  try {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/" });
    req.on("error", () => {});
    req.end();
    await until(() => release !== undefined, "the handler to start");
    req.destroy();
    await until(() => aborted === 1, "request.signal to abort");
    release();
    await until(() => cancelled === 1, "the unread body to be cancelled");
    assert.equal(errors, 0, "a client leaving is not logged as a handler failure");
  } finally {
    console.error = realError;
    await close();
  }
});

test("a handler that stops because the client left is not reported as a failure", async () => {
  let errors = 0;
  let threw = false;
  const realError = console.error;
  console.error = () => errors++;
  const { port, close } = await serve(
    (request) =>
      new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => {
          threw = true;
          reject(new DOMException("The client left.", "AbortError"));
        });
      }),
  );
  try {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/" });
    req.on("error", () => {});
    req.end();
    await new Promise((resolve) => setTimeout(resolve, 30));
    req.destroy();
    await until(() => threw, "the handler to stop");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(errors, 0);
  } finally {
    console.error = realError;
    await close();
  }
});

test("remoteAddressOf gives the connection's address, which no header can set", async () => {
  const seen = [];
  const { port, close } = await serve(async (request) => {
    seen.push({
      address: remoteAddressOf(request),
      copy: remoteAddressOf(new Request(request.url)),
      header: request.headers.get("x-forwarded-for"),
    });
    return new Response("ok");
  });
  try {
    await new Promise((resolve, reject) => {
      httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/",
          headers: { "x-forwarded-for": "203.0.113.9" },
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      )
        .on("error", reject)
        .end();
    });
    assert.equal(seen.length, 1);
    assert.match(seen[0].address, /^(127\.0\.0\.1|::ffff:127\.0\.0\.1|::1)$/);
    assert.equal(seen[0].header, "203.0.113.9", "the header is passed on, and is not the address");
    assert.equal(seen[0].copy, undefined, "a Request the adapter did not build has none");
    assert.equal(remoteAddressOf(new Request("http://host/")), undefined);
  } finally {
    await close();
  }
});
