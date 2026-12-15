import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import next from "next";

const port = 3199;
const host = "127.0.0.1";
const [directory] = process.argv.slice(2);
const python = spawn(process.env.DESKTOP_E2E_PYTHON || "python", [
  "-u", "-m", "evals.desktop_verification_api", directory,
], { cwd: resolve("../backend"), stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
const replies = new Map();
let requestId = 0;
const ready = Promise.withResolvers();
const lines = createInterface({ input: python.stdout });
lines.on("line", line => {
  const message = JSON.parse(line);
  if (message.ready) ready.resolve();
  else {
    replies.get(message.id)?.resolve(message);
    replies.delete(message.id);
  }
});
const pythonExit = once(python, "exit");
function failPending(error) {
  ready.reject(error);
  for (const deferred of replies.values()) deferred.reject(error);
  replies.clear();
}
pythonExit.then(([code]) => failPending(new Error(`Desktop API bridge exited with ${code}`)), failPending);

const app = next({ dev: false, hostname: host, port, dir: process.cwd() });
const nextRequest = app.getRequestHandler();
const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${host}:${port}`);
  if (!url.pathname.startsWith("/backend/")) {
    await nextRequest(request, response);
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const id = ++requestId;
    const deferred = Promise.withResolvers();
    replies.set(id, deferred);
    python.stdin.write(JSON.stringify({
      id,
      method: request.method,
      path: url.pathname.slice("/backend".length) + url.search,
      headers: Object.entries(request.headers).filter(([name]) =>
        !["connection", "content-length", "accept-encoding", "transfer-encoding"].includes(name)),
      body: Buffer.concat(chunks).toString("base64"),
    }) + "\n");
    const result = await deferred.promise;
    for (const [name, value] of result.headers) {
      if (!["connection", "transfer-encoding", "content-encoding", "content-length"].includes(name)) {
        response.appendHeader(name, value);
      }
    }
    response.writeHead(result.status).end(Buffer.from(result.body, "base64"));
  } catch (error) {
    console.error(error.message);
    response.writeHead(502).end();
  }
});

process.once("message", async message => {
  if (message !== "stop") return;
  server.close();
  server.closeAllConnections();
  python.stdin.end();
  const [status] = await pythonExit;
  if (status === 0) process.exit(0);
  process.exit(1);
});

try {
  await Promise.all([ready.promise, app.prepare()]);
  server.listen(port, host);
  await once(server, "listening");
  process.send("ready");
} catch (error) {
  console.error(error);
  python.stdin.end();
  await pythonExit.catch(() => {});
  process.exit(1);
}
