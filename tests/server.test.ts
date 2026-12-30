import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtempDisposable,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { availableParallelism } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { suite, test } from "node:test";
import type { TestFn, TestOptions } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  LoggingMessageNotificationSchema,
  ToolListChangedNotificationSchema
} from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/server";
import { execa } from "execa";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

import { openClient } from "../lib/connection.ts";
import { watchThreads } from "../lib/monitor.ts";
import { createNativeSessions } from "../lib/native-session.ts";
import { closeQueues, enqueueMessage } from "../lib/queue.ts";
import { SessionTransport } from "../lib/session-transport.ts";

const serverPath = fileURLToPath(new URL("../server.ts", import.meta.url));
const monitorPath = fileURLToPath(new URL("../monitor.ts", import.meta.url));

interface FixtureTurn {
  id: string;
  status: string;
  completedAt?: number;
  items?: { phase: string; text: string; type: string }[];
  itemsView?: string;
  error?: { message: string };
}

const fixtureMessage = z.looseObject({
  error: z.unknown().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional()
});

const queueResult = z.looseObject({
  messages: z.array(
    z.looseObject({
      id: z.string(),
      reason: z.string(),
      status: z.string(),
      turnId: z.string().optional()
    })
  )
});
const queueReceipt = z.looseObject({
  id: z.string(),
  reason: z.string(),
  status: z.string()
});
const turnInput = z.looseObject({
  input: z.array(z.looseObject({ text: z.string() }))
});
const monitorParams = z.looseObject({
  cursor: z.string().nullish(),
  includeTurns: z.boolean().optional(),
  threadId: z.string().optional(),
  turnId: z.string().optional()
});
const statusResult = z.looseObject({ status: z.string() });
const discoveredMethods = z.array(
  z.looseObject({ method: z.string(), tool: z.string() })
);

const CATALOG = {
  definitions: { Mode: { enum: ["a", "b", "#/definitions/literal"] } },
  oneOf: [
    {
      properties: {
        method: { enum: ["fs/readFile"] },
        params: {
          properties: { path: { type: "string" } },
          required: ["path"],
          type: "object"
        }
      },
      required: ["method", "params"],
      type: "object"
    },
    {
      properties: {
        method: { enum: ["config/write"] },
        params: {
          properties: { mode: { $ref: "#/definitions/Mode" } },
          required: ["mode"],
          type: "object"
        }
      },
      required: ["method", "params"],
      type: "object"
    },
    {
      properties: {
        method: { enum: ["thread/delete"] },
        params: { type: "object" }
      }
    },
    {
      properties: {
        method: { enum: ["account/rateLimitResetCredit/consume"] }
      }
    },
    {
      properties: {
        method: { enum: ["thread/read"] },
        params: { type: "object" }
      }
    }
  ]
};

const socketFixture = async (
  context: import("node:test").TestContext,
  handler: (input: {
    connections: Set<import("ws").WebSocket>;
    message: z.infer<typeof fixtureMessage>;
    reply: (result: unknown) => void;
    ws: import("ws").WebSocket;
  }) => void,
  options: { failInitialize?: boolean } = {}
) => {
  const temporary = await mkdtempDisposable("/tmp/local-mcp-");
  const directory = temporary.path;
  const socket = path.join(directory, "socket space-\u03A9?#:.sock");
  const http = createServer();
  const wsServer = new WebSocketServer({ server: http });
  const requests: z.infer<typeof fixtureMessage>[] = [];
  const connections = wsServer.clients;
  wsServer.on("connection", (ws) => {
    ws.on("error", () => {});
    ws.on("message", (bytes) => {
      let data;
      if (Buffer.isBuffer(bytes)) {
        data = bytes;
      } else if (Array.isArray(bytes)) {
        data = Buffer.concat(bytes);
      } else {
        data = Buffer.from(bytes);
      }
      const parsed: unknown = JSON.parse(data.toString());
      const message = fixtureMessage.parse(parsed);
      if (message.id !== undefined && message.id !== "" && message.id !== 0) {
        requests.push(message);
        const reply = (result: unknown) => {
          ws.send(JSON.stringify({ id: message.id, result }));
        };
        if (
          message.method === "initialize" &&
          options.failInitialize !== true
        ) {
          reply({});
        } else {
          handler({ connections, message, reply, ws });
        }
      }
    });
  });
  context.after(async () => {
    for (const ws of connections) {
      ws.terminate();
    }
    await promisify(wsServer.close.bind(wsServer))();
    await http[Symbol.asyncDispose]();
    await temporary.remove();
  });
  http.listen(socket);
  await once(http, "listening", { signal: context.signal });
  return { connections, directory, requests, socket, wsServer };
};

const fixture = async (
  context: import("node:test").TestContext,
  handler: Parameters<typeof socketFixture>[1],
  options: {
    catalog?: Record<string, unknown>;
    clientNotifications?: unknown;
    failInitialize?: boolean;
    executable?: string;
    serverNotifications?: unknown;
    serverRequests?: unknown;
  } = {}
) => {
  const client = new Client({ name: "fixture", version: "1" });
  context.after(async () => {
    await client.close();
  });
  const { connections, directory, requests, socket } = await socketFixture(
    context,
    handler,
    options
  );
  const codexBin = path.join(directory, "fake-codex.mjs");
  const transport = new StdioClientTransport({
    args:
      options.executable !== undefined && options.executable !== ""
        ? []
        : [serverPath],
    command:
      options.executable !== undefined && options.executable !== ""
        ? options.executable
        : process.execPath,
    cwd: directory,
    env: {
      ...process.env,
      CODEX_APP_SERVER_SOCKET: socket,
      CODEX_BIN: options.catalog ? codexBin : path.join(directory, "absent"),
      NODE_USE_SYSTEM_CA: "1",
      npm_config_cache: path.join(directory, "npm-cache")
    },
    stderr: "pipe"
  });
  const versionFile = path.join(directory, "version");
  const schemaFile = path.join(directory, "catalog.json");
  const generatedFile = path.join(directory, "generations");
  if (options.catalog) {
    await writeFile(versionFile, "fixture-cli 1");
    await writeFile(
      schemaFile,
      JSON.stringify({
        ClientNotification: options.clientNotifications ?? { oneOf: [] },
        ClientRequest: options.catalog,
        ServerNotification: options.serverNotifications ?? { oneOf: [] },
        ServerRequest: options.serverRequests ?? { oneOf: [] }
      })
    );
    await writeFile(
      codexBin,
      `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  process.stdout.write(readFileSync(${JSON.stringify(versionFile)}, "utf-8"));
} else {
  appendFileSync(${JSON.stringify(generatedFile)}, "generated\\n");
  const schemas = JSON.parse(readFileSync(${JSON.stringify(schemaFile)}, "utf-8"));
  for (const [name, schema] of Object.entries(schemas)) {
    writeFileSync(process.argv[5] + "/" + name + ".json", JSON.stringify(schema));
  }
}
`
    );
    await chmod(codexBin, 0o755);
  }
  await client.connect(transport);
  return {
    client,
    connections,
    directory,
    generatedFile,
    requests,
    schemaFile,
    socket,
    versionFile
  };
};

const call = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
) => {
  const result = z
    .looseObject({
      content: z.tuple([z.looseObject({ text: z.string() })]).rest(z.unknown()),
      isError: z.boolean().optional()
    })
    .parse(await client.callTool({ arguments: args, name }));
  return {
    error: result.isError === true,
    text: result.content[0].text,
    value:
      result.isError === true
        ? null
        : z.json().parse(JSON.parse(result.content[0].text))
  };
};

const direction = (method: string) => ({
  oneOf: [{ properties: { method: { enum: [method] } } }]
});

await test("notification handler failures close the connection and reject pending requests", async (t) => {
  const { connections, socket } = await socketFixture(
    t,
    ({ message, reply }) => {
      if (message.method !== "thread/read") {
        reply({});
      }
    }
  );
  t.mock.property(process, "env", {
    ...process.env,
    CODEX_APP_SERVER_SOCKET: socket
  });
  const client = await openClient({
    onNotification: () => {
      throw new Error("notification failed");
    }
  });
  const pending = client.request("thread/read", {});
  const [ws] = connections;
  assert.notEqual(ws, undefined);
  ws.send(JSON.stringify({ method: "thread/status/changed", params: {} }));
  await assert.rejects(pending, /notification failed/u);
  await t.waitFor(
    () => {
      assert.equal(connections.size, 0);
    },
    { timeout: 2000 }
  );
});

await test("queue deadline bounds stalled initialization before delivery", async (t) => {
  const { requests, socket, connections } = await socketFixture(t, () => {}, {
    failInitialize: true
  });
  t.mock.property(process, "env", {
    ...process.env,
    CODEX_APP_SERVER_SOCKET: socket
  });
  t.after(closeQueues);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queued = enqueueMessage("deadline-fixture", "pending text");
  await t.waitFor(
    () => {
      assert.equal(requests.length, 1);
    },
    { timeout: 2000 }
  );
  t.mock.timers.tick(1_800_000);
  const result = await queued;
  assert.equal(result.status, "refused");
  assert.match(z.string().parse(result.reason), /deadline expired/u);
  t.mock.timers.reset();
  await t.waitFor(
    () => {
      assert.equal(connections.size, 0);
    },
    { timeout: 2000 }
  );
  assert.deepEqual(
    requests.map((request) => request.method),
    ["initialize"]
  );
});

await test(
  "native commands with disabled timeouts outlive the shared request deadline",
  { timeout: 10_000 },
  async (t) => {
    const started = Promise.withResolvers<{
      params: unknown;
      reply: (result: unknown) => void;
    }>();
    const ordinary: PromiseWithResolvers<void> = Promise.withResolvers();
    const { connections, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        if (message.method === "command/exec") {
          started.resolve({ params: message.params, reply });
        } else if (message.method === "thread/read") {
          ordinary.resolve();
        }
      }
    );
    t.mock.property(process, "env", {
      ...process.env,
      CODEX_APP_SERVER_SOCKET: socket
    });
    const { server } = new McpServer({ name: "fixture", version: "1" });
    const native = createNativeSessions(server);
    t.after(() => {
      native.close();
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
      const deadline = new AbortController();
      setTimeout(() => {
        deadline.abort(new DOMException("Request timed out", "TimeoutError"));
      }, milliseconds);
      return deadline.signal;
    });
    const args = { command: ["fixture"], disableTimeout: true };
    const expected = { exitCode: 0, stderr: "", stdout: "fixture" };
    const [result, expired] = await Promise.all([
      native.request("command/exec", args),
      native.request("thread/read", { threadId: "fixture" }),
      (async () => {
        const [{ params, reply }] = await Promise.all([
          started.promise,
          ordinary.promise
        ]);
        assert.deepEqual(params, args);
        t.mock.timers.tick(300_001);
        reply(expected);
      })()
    ]);
    assert.deepEqual(
      JSON.parse(z.string().parse(result.content[0]?.text)),
      expected
    );
    assert.ok("isError" in expired && expired.isError === true);
    t.mock.timers.reset();
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  }
);

await test("closing stdio during discovery cancels native schema generation", async (t) => {
  const temporary = await mkdtempDisposable("/tmp/local-mcp-discovery-");
  const directory = temporary.path;
  t.after(async () => {
    await temporary.remove();
  });
  const binary = path.join(directory, "fake-codex.mjs");
  const started = path.join(directory, "started");
  await writeFile(
    binary,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  console.log("fixture-cli 1");
} else {
  writeFileSync(${JSON.stringify(started)}, "fixture");
  setTimeout(() => process.exit(2), 10_000);
}
`,
    { mode: 0o700 }
  );
  const child = spawn(process.execPath, [serverPath], {
    cwd: directory,
    env: {
      CODEX_APP_SERVER_SOCKET: path.join(directory, "absent.sock"),
      CODEX_BIN: binary,
      CODEX_HOME: directory,
      HOME: directory,
      TMPDIR: directory
    },
    killSignal: "SIGKILL",
    timeout: 5000
  });
  const exited = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
    stdout.push(chunk);
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
    stderr.push(chunk);
  });
  child.stdin.write(
    `${JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "offline-fixture",
            version: "1"
          },
          "io.modelcontextprotocol/protocolVersion": "2026-07-28"
        }
      }
    })}\n`
  );
  await t.waitFor(
    () => {
      assert.ok(existsSync(started), stderr.join(""));
    },
    { timeout: 3000 }
  );
  child.stdin.end();
  assert.deepEqual(await exited, [0, null], stderr.join(""));
  assert.equal(stdout.join(""), "");
  const files = await readdir(directory);
  assert.deepEqual(files.toSorted(), ["fake-codex.mjs", "started"]);
});

await test("watch logging respects stdout backpressure and SDK closure releases sockets and drains", async (t) => {
  const { connections, requests, socket } = await socketFixture(
    t,
    ({ message, reply }) => {
      if (message.method !== "command/exec") {
        reply({});
      }
    }
  );
  t.mock.property(process, "env", {
    ...process.env,
    CODEX_APP_SERVER_SOCKET: socket
  });
  let finishWrite;
  const stdin = new PassThrough();
  const stdout = new Writable({
    highWaterMark: 64,
    write(_bytes, _encoding, done) {
      finishWrite = done;
    }
  });
  const { server } = new McpServer(
    { name: "fixture", version: "1" },
    { capabilities: { logging: {} } }
  );
  const native = createNativeSessions(server);
  const transport = new SessionTransport(native.close, stdin, stdout, {
    maxBufferSize: 1024
  });
  t.after(async () => {
    native.close();
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });
  await server.connect(transport);
  await native.request("fs/watch", {
    path: "/fixture",
    watchId: "backpressure"
  });
  const [owner] = connections;
  const commandClosed = assert.rejects(
    native.request("command/exec", {
      command: ["fixture"],
      disableTimeout: true,
      processId: "closed-command"
    }),
    /closed/u
  );
  await t.waitFor(() => {
    assert.equal(requests.at(-1)?.method, "command/exec");
    assert.equal(connections.size, 2);
  });
  const note = JSON.stringify({
    method: "fs/changed",
    params: { paths: ["/fixture"], watchId: "backpressure" }
  });
  for (let count = 0; count < 200; count += 1) {
    owner.send(note);
  }
  await t.waitFor(() => {
    assert.equal(stdout.listenerCount("drain"), 1);
  });
  const buffered = stdout.writableLength;
  await delay(50);
  assert.equal(stdout.writableLength, buffered);
  assert.equal(stdout.listenerCount("drain"), 1);
  stdin.write(Buffer.alloc(1025));
  await commandClosed;
  await t.waitFor(() => {
    assert.equal(connections.size, 0);
  });
  assert.equal(stdout.listenerCount("drain"), 0);
  assert.equal(stdin.readableEnded, false);
  await assert.rejects(
    native.request("fs/watch", { path: "/fixture", watchId: "closed" }),
    /closed/u
  );
  z.function().parse(finishWrite)();
});

await test("monitor backpressure stops notification work and cancellation releases both read-only sockets", async (t) => {
  const { connections, requests, socket } = await socketFixture(
    t,
    ({ message, reply }) => {
      reply(
        message.method === "thread/read"
          ? { thread: { status: "active" } }
          : { data: [] }
      );
    }
  );
  t.mock.property(process, "env", {
    ...process.env,
    CODEX_APP_SERVER_SOCKET: socket
  });
  const stop = new AbortController();
  const events = [];
  const done = (async () => {
    try {
      await watchThreads({
        emit: async (event, signal) => {
          events.push(event);
          await once(signal, "abort");
        },
        includeInitial: true,
        includeUnnamed: true,
        signal: stop.signal,
        statuses: ["active", "idle", "failed", "systemError"],
        threadIds: ["backpressure"]
      });
    } catch (error) {
      assert.equal(
        stop.signal.aborted,
        true,
        error instanceof Error ? error.message : "Monitor failed"
      );
    }
  })();
  t.after(async () => {
    stop.abort();
    await done;
  });
  await t.waitFor(() => {
    assert.equal(events.length, 1);
  });
  assert.equal(connections.size, 2);
  const reads = requests.length;
  const [owner] = connections;
  for (let count = 0; count < 200; count += 1) {
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: "idle", threadId: "backpressure" }
      })
    );
  }
  await delay(50);
  assert.equal(events.length, 1);
  assert.equal(requests.length, reads);
  stop.abort();
  await done;
  await t.waitFor(() => {
    assert.equal(connections.size, 0);
  });
  assert.equal(events.length, 1);
});

const concurrency = Math.max(1, Math.floor(availableParallelism() / 2));

type RegisterTest = (
  name: string,
  optionsOrTest: TestOptions | TestFn,
  implementation?: TestFn
) => void;

const defineTests = (define: (register: RegisterTest) => void) => async () => {
  const pending: Promise<void>[] = [];
  define((name, optionsOrTest, implementation) => {
    pending.push(
      typeof optionsOrTest === "function"
        ? test(name, optionsOrTest)
        : test(name, optionsOrTest, implementation)
    );
  });
  await Promise.all(pending);
};

const mcpTests = (it: RegisterTest) => {
  it("lists self-describing curated tools and dispatches a thread list request", async (t) => {
    const { client, requests } = await fixture(t, ({ reply }) => {
      reply({
        data: [{ id: "fixture-thread", preview: "Fixture", source: "exec" }]
      });
    });
    const { tools } = await client.listTools();
    for (const tool of tools) {
      assert.ok(tool.description !== undefined && tool.description !== "");
      assert.ok(tool.inputSchema.properties);
      for (const field of Object.values(tool.inputSchema.properties)) {
        assert.ok(
          z.looseObject({ description: z.string() }).parse(field).description
            .length > 0
        );
      }
    }
    const result = await call(client, "codex_threads");
    assert.equal(result.error, false);
    const threads = z
      .array(z.looseObject({ id: z.string() }))
      .parse(result.value);
    assert.equal(threads[0].id, "fixture-thread");
    assert.equal(requests.at(-1)?.method, "thread/list");
  });

  it("installed package executables dispatch MCP requests and report thread status", async (t) => {
    const temporary = await mkdtempDisposable("/tmp/local-mcp-package-");
    const directory = temporary.path;
    t.after(temporary.remove.bind(temporary));
    const packArgs = ["pack", "--json", "--pack-destination", directory];
    const { stdout } = await execa(
      "npm",
      ["husky", "run-s"].every((name) =>
        existsSync(new URL(`../node_modules/.bin/${name}`, import.meta.url))
      )
        ? packArgs
        : [
            "exec",
            "--yes",
            "--package=husky@^9.1.7",
            "--package=npm-run-all2@^9.1.0",
            "--",
            "npm",
            ...packArgs
          ],
      { cwd: path.dirname(serverPath) }
    );
    const receipt: unknown = JSON.parse(stdout);
    const [packed] = z
      .tuple([
        z.looseObject({
          filename: z.string(),
          files: z.array(z.looseObject({ path: z.string() }))
        })
      ])
      .parse(
        Array.isArray(receipt)
          ? receipt
          : Object.values(z.record(z.string(), z.unknown()).parse(receipt))
      );
    assert.ok(
      packed.files.every(({ path: filename }) => !filename.endsWith(".ts"))
    );
    const installDirectory = path.join(directory, "installed");
    await execa(
      "npm",
      [
        "install",
        "--prefix",
        installDirectory,
        path.join(directory, packed.filename)
      ],
      { cwd: directory }
    );
    const executableDirectory = path.join(
      installDirectory,
      "node_modules",
      ".bin"
    );
    const {
      client,
      directory: serverDirectory,
      requests,
      socket
    } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/start") {
          const { ephemeral } = z
            .object({ ephemeral: z.boolean().optional() })
            .parse(message.params);
          reply({
            thread: {
              id: ephemeral === true ? "fixture-ephemeral" : "fixture-new"
            }
          });
        } else if (message.method === "turn/start") {
          const { input } = turnInput.parse(message.params);
          if (input[0]?.text === "Fixture refused turn") {
            ws.send(
              JSON.stringify({
                error: { code: -32_602, message: "Fixture input rejected" },
                id: message.id
              })
            );
          } else {
            ws.close();
          }
        } else if (message.method === "mcpServer/tool/call") {
          reply({ content: [{ text: "fixture text", type: "text" }] });
        } else {
          reply({ fixture: "raw" });
        }
      },
      {
        catalog: {
          ...CATALOG,
          oneOf: [
            ...CATALOG.oneOf,
            {
              properties: {
                method: { const: "fs/watch" },
                params: { type: "object" }
              }
            }
          ]
        },
        executable: path.join(executableDirectory, "codex-app-server")
      }
    );
    const proxied = await client.callTool({
      arguments: { server: "fixture-server", tool: "fixture-tool" },
      name: "codex_mcp_tool"
    });
    assert.deepEqual(proxied, {
      content: [{ text: "fixture text", type: "text" }]
    });
    const started = requests.find(
      (request) => request.method === "thread/start"
    );
    const startParams = z
      .looseObject({ cwd: z.string(), ephemeral: z.boolean() })
      .parse(started?.params);
    assert.equal(startParams.ephemeral, true);
    assert.ok(
      startParams.cwd.startsWith("/tmp/local-mcp-") ||
        startParams.cwd.startsWith("/private/tmp/local-mcp-")
    );
    assert.deepEqual(requests.at(-1)?.params, {
      arguments: {},
      server: "fixture-server",
      threadId: "fixture-ephemeral",
      tool: "fixture-tool"
    });
    const native = await call(client, "codex_thread_read", {
      threadId: "fixture-thread"
    });
    assert.deepEqual(native.value, { fixture: "raw" });
    assert.deepEqual(requests.at(-1)?.params, { threadId: "fixture-thread" });
    const firstTurnCalls = requests.length;
    const refused = await call(client, "codex_start", {
      cwd: serverDirectory,
      text: "Fixture refused turn"
    });
    const lost = await call(client, "codex_start", {
      cwd: serverDirectory,
      text: "Fixture lost turn acknowledgement"
    });
    for (const result of [refused, lost]) {
      assert.equal(result.error, true);
      assert.match(result.text, /fixture-new/u);
      assert.match(result.text, /turn\/start/u);
    }
    assert.match(refused.text, /Fixture input rejected/u);
    assert.match(refused.text, /daemon rejected/u);
    assert.doesNotMatch(refused.text, /first turn may already have started/u);
    assert.match(lost.text, /first turn may already have started/u);
    assert.deepEqual(
      requests.slice(firstTurnCalls).map(({ method }) => method),
      [
        "initialize",
        "thread/start",
        "turn/start",
        "initialize",
        "thread/start",
        "turn/start"
      ]
    );
    await t.test(
      "serves MCP 2026-07-28 directly over installed stdio",
      async () => {
        const child = spawn(
          path.join(executableDirectory, "codex-app-server"),
          [],
          {
            cwd: serverDirectory,
            env: {
              CODEX_APP_SERVER_SOCKET: socket,
              CODEX_BIN: path.join(serverDirectory, "fake-codex.mjs"),
              CODEX_HOME: serverDirectory,
              HOME: serverDirectory,
              PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(
                path.delimiter
              ),
              TMPDIR: serverDirectory
            },
            killSignal: "SIGKILL",
            stdio: ["pipe", "pipe", "pipe"],
            timeout: 10_000
          }
        );
        const exited = once(child, "close");
        const lines = createInterface({ input: child.stdout });
        const frames = lines[Symbol.asyncIterator]();
        const stderr: string[] = [];
        child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
          stderr.push(chunk);
        });
        let id = 0;
        const request = async (
          method: string,
          params: Record<string, unknown> = {},
          version = "2026-07-28"
        ) => {
          id += 1;
          child.stdin.write(
            `${JSON.stringify({
              id,
              jsonrpc: "2.0",
              method,
              params: {
                ...params,
                _meta: {
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": {
                    name: "offline-fixture",
                    version: "1"
                  },
                  "io.modelcontextprotocol/protocolVersion": version
                }
              }
            })}\n`
          );
          const frame = await frames.next();
          assert.equal(frame.done, false, stderr.join(""));
          const reply = z
            .object({
              error: z.unknown().optional(),
              id: z.number(),
              jsonrpc: z.literal("2.0"),
              result: z.unknown().optional()
            })
            .parse(JSON.parse(z.string().parse(frame.value)));
          assert.equal(reply.id, id);
          assert.notEqual(
            reply.error === undefined,
            reply.result === undefined
          );
          return reply;
        };
        try {
          const unsupported = await request(
            "server/discover",
            {},
            "1900-01-01"
          );
          assert.deepEqual(
            z
              .object({
                code: z.literal(-32_022),
                data: z.object({
                  requested: z.string(),
                  supported: z.array(z.string())
                })
              })
              .parse(unsupported.error).data,
            {
              requested: "1900-01-01",
              supported: ["2026-07-28"]
            }
          );
          const discovered = await request("server/discover");
          assert.ok(
            z
              .object({
                supportedVersions: z.array(z.string())
              })
              .parse(discovered.result)
              .supportedVersions.includes("2026-07-28")
          );
          const listed = await request("tools/list");
          const names = z
            .object({ tools: z.array(z.object({ name: z.string() })) })
            .parse(listed.result).tools;
          assert.ok(names.some(({ name }) => name === "codex_queue_summary"));
          const local = await request("tools/call", {
            arguments: { thread_id: "fixture-thread" },
            name: "codex_queue_summary"
          });
          assert.deepEqual(
            JSON.parse(
              z
                .object({
                  content: z.tuple([
                    z.object({ text: z.string(), type: z.literal("text") })
                  ]),
                  resultType: z.literal("complete")
                })
                .parse(local.result).content[0].text
            ),
            {
              counts: {},
              exceptions: [],
              unfinished: []
            }
          );
          const nativeRead = await request("tools/call", {
            arguments: { threadId: "fixture-thread" },
            name: "codex_thread_read"
          });
          assert.deepEqual(
            JSON.parse(
              z
                .object({
                  content: z.tuple([
                    z.object({ text: z.string(), type: z.literal("text") })
                  ])
                })
                .parse(nativeRead.result).content[0].text
            ),
            { fixture: "raw" }
          );
          const requestCount = requests.length;
          const refusedWatch = await request("tools/call", {
            arguments: { path: "/fixture", watchId: "unsupported" },
            name: "codex_fs_watch"
          });
          assert.match(
            z
              .object({
                content: z.tuple([z.object({ text: z.string() })]),
                isError: z.literal(true)
              })
              .parse(refusedWatch.result).content[0].text,
            /legacy MCP connection/u
          );
          assert.equal(requests.length, requestCount);
          child.stdin.end();
          const end = await frames.next();
          assert.equal(end.done, true);
          assert.deepEqual(await exited, [0, null], stderr.join(""));
          assert.deepEqual(stderr, []);
        } finally {
          lines.close();
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await exited;
          }
        }
      }
    );
    const monitorFixture = await socketFixture(t, ({ message, reply }) => {
      reply(
        message.method === "thread/read"
          ? { thread: { name: "Fixture", status: { type: "idle" } } }
          : { data: [] }
      );
    });
    const installedMonitor = await execa(
      path.join(executableDirectory, "codex-thread-monitor"),
      [
        "--include-initial",
        "--status",
        "idle",
        "--thread",
        "fixture-thread",
        "--timeout-seconds",
        "1"
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          CODEX_APP_SERVER_SOCKET: monitorFixture.socket,
          NODE_USE_SYSTEM_CA: "1"
        }
      }
    );
    const event = z.looseObject({ status: z.string(), threadId: z.string() });
    assert.deepEqual(event.parse(JSON.parse(installedMonitor.stdout)), {
      event: "threadStatus",
      previous: null,
      status: "idle",
      threadId: "fixture-thread",
      threadName: "Fixture"
    });
    assert.deepEqual(
      monitorFixture.requests.map(({ method }) => method),
      ["initialize", "initialize", "thread/turns/list", "thread/read"]
    );
  });

  it("preserves MCP tool images and structured content with a null error flag", async (t) => {
    const image = {
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
      mimeType: "image/png",
      type: "image"
    };
    const { client } = await fixture(t, ({ message, reply }) => {
      reply(
        message.method === "thread/start"
          ? { thread: { id: "fixture-ephemeral" } }
          : {
              content: [image],
              isError: null,
              structuredContent: { fixture: true }
            }
      );
    });
    const result = await client.callTool({
      arguments: { server: "fixture-server", tool: "fixture-tool" },
      name: "codex_mcp_tool"
    });
    assert.deepEqual(result, {
      content: [image],
      structuredContent: { fixture: true }
    });
  });

  it("preserves the content and flag of an MCP tool error", async (t) => {
    const { client } = await fixture(t, ({ message, reply }) => {
      reply(
        message.method === "thread/start"
          ? { thread: { id: "fixture-ephemeral" } }
          : {
              content: [{ text: "fixture tool failed", type: "text" }],
              isError: true
            }
      );
    });
    const result = await client.callTool({
      arguments: { server: "fixture-server", tool: "fixture-tool" },
      name: "codex_mcp_tool"
    });
    assert.deepEqual(result, {
      content: [{ text: "fixture tool failed", type: "text" }],
      isError: true
    });
  });

  it("reports a proxy socket loss as an MCP tool error", async (t) => {
    const { client } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "thread/start") {
        reply({ thread: { id: "fixture-ephemeral" } });
      } else {
        ws.close();
      }
    });
    const result = await client.callTool({
      arguments: { server: "fixture-server", tool: "fixture-tool" },
      name: "codex_mcp_tool"
    });
    assert.deepEqual(result, {
      content: [{ text: "App-server connection closed", type: "text" }],
      isError: true
    });
  });

  it("starts a new thread's first turn directly, while existing threads resume", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply }) => {
      if (message.method === "thread/start") {
        reply({ thread: { id: "fixture-new" } });
      } else if (message.method === "turn/start") {
        reply({ turn: { id: "fixture-turn" } });
      } else if (message.method === "thread/read") {
        reply({ thread: { turns: [] } });
      } else {
        reply({});
      }
    });
    const started = await call(client, "codex_start", {
      cwd: "/tmp",
      name: "Fixture",
      text: "Authorized fixture turn"
    });
    assert.equal(started.error, false);
    assert.deepEqual(started.value, {
      threadId: "fixture-new",
      turn: { finalMessage: null, status: "started", turnId: "fixture-turn" }
    });
    assert.deepEqual(
      requests.map((request) => request.method),
      ["initialize", "thread/start", "thread/name/set", "turn/start"]
    );
    await call(client, "codex_send", {
      text: "Authorized fixture turn",
      thread_id: "fixture-existing"
    });
    assert.deepEqual(
      requests.slice(-4).map((request) => request.method),
      ["initialize", "thread/read", "thread/resume", "turn/start"]
    );
  });

  it("codex_start reports the created thread when naming fails", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "thread/start") {
        reply({ thread: { id: "fixture-new" } });
      } else if (message.method === "thread/name/set") {
        ws.send(
          JSON.stringify({
            error: { code: -32_602, message: "Fixture name rejected" },
            id: message.id
          })
        );
      } else {
        reply({});
      }
    });
    const failed = await call(client, "codex_start", {
      cwd: "/tmp",
      name: "Fixture",
      text: "Authorized fixture turn"
    });
    assert.equal(failed.error, true);
    assert.match(failed.text, /fixture-new/u);
    assert.match(failed.text, /thread\/name\/set/u);
    assert.match(failed.text, /-32602/u);
    assert.match(failed.text, /Fixture name rejected/u);
    assert.deepEqual(
      requests.map(({ method }) => method),
      ["initialize", "thread/start", "thread/name/set"]
    );
  });

  it("codex_start reports the created thread when the first turn response is lost", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "thread/start") {
        reply({ thread: { id: "fixture-new" } });
      } else if (message.method === "turn/start") {
        ws.close();
      } else {
        reply({});
      }
    });
    const failed = await call(client, "codex_start", {
      cwd: "/tmp",
      name: "Fixture",
      text: "Authorized fixture turn"
    });
    assert.equal(failed.error, true);
    assert.match(failed.text, /fixture-new/u);
    assert.match(failed.text, /turn\/start/u);
    assert.match(failed.text, /first turn may already have started/u);
    assert.match(failed.text, /App-server connection closed/u);
    assert.deepEqual(
      requests.map(({ method }) => method),
      ["initialize", "thread/start", "thread/name/set", "turn/start"]
    );
  });

  it("rejects non-positive page and trailing counts before opening a daemon connection", async (t) => {
    const { client, requests } = await fixture(t, ({ reply }) => {
      reply({ thread: { turns: [{ id: "old" }, { id: "new" }] } });
    });
    const invalid = await Promise.all(
      [0, -1].flatMap((turns) => [
        call(client, "codex_tail", { thread_id: "fixture-thread", turns }),
        call(client, "codex_threads", { limit: turns })
      ])
    );
    for (const result of invalid) {
      assert.equal(result.error, true);
    }
    assert.equal(requests.length, 0);
    const result = await call(client, "codex_tail", {
      thread_id: "fixture-thread",
      turns: 1
    });
    assert.deepEqual(
      z
        .looseObject({ turns: z.array(z.looseObject({ id: z.string() })) })
        .parse(result.value)
        .turns.map((turn) => turn.id),
      ["new"]
    );
  });

  it("failed and interrupted waited sends return no final message", async (t) => {
    const diagnostic = {
      codexErrorInfo: "usageLimitExceeded",
      message: "Fixture diagnostic"
    };
    const { client } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "turn/start") {
        const [status, phase] =
          turnInput.parse(message.params).input[0]?.text.split(" ") ?? [];
        const id = `fixture-${status}-${phase}-turn`;
        for (const note of [
          {
            method: "turn/completed",
            params: { turn: { id: "other", status: "completed" } }
          },
          {
            method: "item/completed",
            params: {
              item: {
                phase,
                text: "Fixture agent message",
                type: "agentMessage"
              },
              turnId: id
            }
          },
          {
            method: "turn/completed",
            params: {
              turn: {
                error: status === "failed" ? diagnostic : null,
                id,
                status
              }
            }
          }
        ]) {
          ws.send(JSON.stringify(note));
        }
        reply({ turn: { id } });
      } else {
        reply(
          message.method === "thread/read" ? { thread: { turns: [] } } : {}
        );
      }
    });
    await Promise.all(
      ["failed", "interrupted"].flatMap((status) =>
        ["commentary", "final_answer"].map(async (phase) => {
          await t.test(`${status} after ${phase}`, async () => {
            const result = await call(client, "codex_send", {
              text: `${status} ${phase}`,
              thread_id: `fixture-${status}-${phase}`,
              wait_seconds: 2
            });
            assert.deepEqual(result.value, {
              ...(status === "failed" ? { error: diagnostic } : {}),
              finalMessage: null,
              status,
              turnId: `fixture-${status}-${phase}-turn`
            });
          });
        })
      )
    );
  });

  it("generated completion interleavings return only the requested turn", async (t) => {
    let current = 0;
    const { client } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "turn/start") {
        const id = `generated-turn-${current}`;
        const notes = [
          {
            method: "turn/completed",
            params: { turn: { id: `other-${current}`, status: "failed" } }
          },
          ...[
            { phase: "final_answer", text: `answer-${current}`, turnId: id },
            {
              phase: "final_answer",
              text: `other-${current}`,
              turnId: `other-${current}`
            },
            { phase: "final_answer", text: "Unattributed answer" },
            { phase: "partial_answer", text: "Partial answer", turnId: id },
            { phase: null, text: "Unclassified message", turnId: id }
          ].map(({ phase, text, turnId }) => ({
            method: "item/completed",
            params: {
              item: { phase, text, type: "agentMessage" },
              turnId
            }
          })),
          {
            method: "turn/completed",
            params: { turn: { id, status: "completed" } }
          }
        ];
        for (const [index, note] of notes.entries()) {
          if (index === current) {
            reply({ turn: { id } });
          }
          ws.send(JSON.stringify(note));
        }
        if (current === notes.length) {
          reply({ turn: { id } });
        }
      } else {
        reply(
          message.method === "thread/read" ? { thread: { turns: [] } } : {}
        );
      }
    });
    const checkInterleaving = async () => {
      const result = await call(client, "codex_send", {
        text: `request-${current}`,
        thread_id: `generated-thread-${current}`,
        wait_seconds: 2
      });
      assert.deepEqual(result.value, {
        finalMessage: `answer-${current}`,
        status: "completed",
        turnId: `generated-turn-${current}`
      });
      current += 1;
      if (current <= 7) {
        await checkInterleaving();
      }
    };
    await checkInterleaving();
  });

  it("reports wait timeout and socket closure during a turn", async (t) => {
    let drop = false;
    const { client } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "turn/start") {
        reply({ turn: { id: "fixture-turn" } });
      } else if (message.method === "thread/read") {
        reply({ thread: { turns: [] } });
      } else {
        reply({});
      }
      if (message.method === "turn/start" && drop) {
        ws.close();
      }
    });
    const args = {
      text: "Authorized fixture turn",
      thread_id: "fixture-thread",
      wait_seconds: 0.05
    };
    const timeout = await call(client, "codex_send", args);
    assert.equal(statusResult.parse(timeout.value).status, "waitTimedOut");
    drop = true;
    const closed = await call(client, "codex_send", {
      ...args,
      wait_seconds: 2
    });
    assert.equal(statusResult.parse(closed.value).status, "connectionClosed");
  });

  for (const failure of ["close", "frame"]) {
    it(`fails pending requests promptly on ${failure} and survives the connection failure`, async (t) => {
      let mode = failure;
      const { client } = await fixture(t, ({ reply, ws }) => {
        if (mode === "close") {
          ws.close();
        } else if (mode === "frame") {
          z.instanceof(Socket)
            .parse(Object.getOwnPropertyDescriptor(ws, "_socket")?.value)
            .write(Buffer.from([0x83, 0x00]));
        } else {
          reply({ data: [] });
        }
      });
      const before = performance.now();
      const result = await call(client, "codex_threads");
      assert.equal(result.error, true);
      assert.ok(performance.now() - before < 2000);
      mode = "success";
      const recovered = await call(client, "codex_threads");
      assert.equal(recovered.error, false);
    });
  }

  it("closes rejected initialization connections and keeps reset-credit refusal offline", async (t) => {
    const { client, connections, requests } = await fixture(
      t,
      ({ message, ws }) => {
        ws.send(
          JSON.stringify({
            error: {
              code: -32_600,
              message: "Fixture incompatible protocol"
            },
            id: message.id
          })
        );
      },
      { catalog: CATALOG, failInitialize: true }
    );
    const refused = await call(
      client,
      "codex_account_rateLimitResetCredit_consume"
    );
    assert.equal(refused.error, true);
    assert.match(refused.text, /requires a separate direct human instruction/u);
    assert.equal(requests.length, 0);
    const failures = await Promise.all(
      Array.from({ length: 3 }, async () => await call(client, "codex_threads"))
    );
    for (const result of failures) {
      assert.match(result.text, /Fixture incompatible protocol/u);
    }
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  it("steers and interrupts only an in-progress last turn with its ID filled in", async (t) => {
    let status = "inProgress";
    const { client, requests } = await fixture(t, ({ message, reply }) => {
      if (message.method === "thread/read") {
        reply({
          thread: {
            turns: [
              { id: "old", status: "completed" },
              { id: "live", status }
            ]
          }
        });
      } else if (message.method === "turn/steer") {
        reply({ turnId: "live" });
      } else {
        reply({});
      }
    });
    const steered = await call(client, "codex_steer", {
      mode: "steer",
      text: "Authorized steer",
      thread_id: "fixture-thread"
    });
    assert.equal(
      z.looseObject({ turnId: z.string() }).parse(steered.value).turnId,
      "live"
    );
    assert.deepEqual(requests.at(-1)?.params, {
      expectedTurnId: "live",
      input: [{ text: "Authorized steer", type: "text" }],
      threadId: "fixture-thread"
    });
    await call(client, "codex_interrupt", { thread_id: "fixture-thread" });
    assert.deepEqual(requests.at(-1)?.params, {
      threadId: "fixture-thread",
      turnId: "live"
    });
    status = "completed";
    const before = requests.length;
    const refused = [
      await call(client, "codex_steer", {
        text: "Late",
        thread_id: "fixture-thread"
      }),
      await call(client, "codex_interrupt", { thread_id: "fixture-thread" })
    ];
    for (const result of refused) {
      assert.equal(result.error, true);
      assert.match(result.text, /not inProgress/u);
    }
    assert.deepEqual(
      requests
        .slice(before)
        .map((request) => request.method)
        .toSorted((left, right) => (left ?? "").localeCompare(right ?? "")),
      ["initialize", "initialize", "thread/read", "thread/read"]
    );
  });

  it("sends thin thread requests for fork, rename, goal, loaded list, and compaction", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply }) => {
      reply(
        message.method === "thread/fork" ? { thread: { id: "forked" } } : {}
      );
    });
    const forked = await call(client, "codex_fork", {
      last_turn_id: "turn-1",
      name: "Fork",
      thread_id: "fixture-thread"
    });
    assert.equal(forked.error, false);
    assert.deepEqual(forked.value, { threadId: "forked" });
    const methods = () =>
      requests
        .map((request) => request.method)
        .filter((m) => m !== "initialize");
    assert.deepEqual(methods(), ["thread/fork", "thread/name/set"]);
    assert.deepEqual(requests.find((r) => r.method === "thread/fork")?.params, {
      excludeTurns: true,
      lastTurnId: "turn-1",
      threadId: "fixture-thread"
    });
    assert.deepEqual(
      requests.find((r) => r.method === "thread/name/set")?.params,
      { name: "Fork", threadId: "forked" }
    );
    await call(client, "codex_rename", {
      name: "New",
      thread_id: "fixture-thread"
    });
    await call(client, "codex_goal", {
      action: "get",
      thread_id: "fixture-thread"
    });
    await call(client, "codex_goal", {
      action: "set",
      objective: "Goal",
      status: "paused",
      thread_id: "fixture-thread",
      token_budget: 100
    });
    assert.deepEqual(requests.at(-1)?.params, {
      objective: "Goal",
      status: "paused",
      threadId: "fixture-thread",
      tokenBudget: 100
    });
    await call(client, "codex_goal", {
      action: "clear",
      thread_id: "fixture-thread"
    });
    await call(client, "codex_loaded", { limit: 5 });
    await call(client, "codex_compact", { thread_id: "fixture-thread" });
    assert.deepEqual(methods().slice(2), [
      "thread/name/set",
      "thread/goal/get",
      "thread/goal/set",
      "thread/goal/clear",
      "thread/loaded/list",
      "thread/compact/start"
    ]);
  });

  it("codex_fork reports the created fork when naming fails", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "thread/fork") {
        reply({ thread: { id: "fixture-fork" } });
      } else if (message.method === "thread/name/set") {
        ws.send(
          JSON.stringify({
            error: { code: -32_602, message: "Fixture name rejected" },
            id: message.id
          })
        );
      } else {
        reply({});
      }
    });
    const failed = await call(client, "codex_fork", {
      name: "Fork",
      thread_id: "fixture-thread"
    });
    assert.equal(failed.error, true);
    assert.match(failed.text, /fixture-fork/u);
    assert.match(failed.text, /thread\/name\/set/u);
    assert.match(failed.text, /-32602/u);
    assert.match(failed.text, /Fixture name rejected/u);
    assert.deepEqual(
      requests.map(({ method }) => method),
      ["initialize", "thread/fork", "thread/name/set"]
    );
  });

  it("goal setter forwards empty objectives and preserves native rejection", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply, ws }) => {
      if (
        message.method === "thread/goal/set" &&
        z
          .looseObject({ objective: z.string().optional() })
          .parse(message.params).objective === ""
      ) {
        ws.send(
          JSON.stringify({
            error: { code: -32_602, message: "empty objective refused" },
            id: message.id
          })
        );
      } else {
        reply({});
      }
    });
    const omitted = await call(client, "codex_goal", {
      action: "set",
      status: "paused",
      thread_id: "fixture-thread"
    });
    assert.equal(omitted.error, false);
    assert.deepEqual(requests.at(-1)?.params, {
      status: "paused",
      threadId: "fixture-thread"
    });
    const empty = await call(client, "codex_goal", {
      action: "set",
      objective: "",
      status: "paused",
      thread_id: "fixture-thread"
    });
    assert.equal(empty.error, true);
    assert.match(empty.text, /"code":-32602/u);
    assert.deepEqual(requests.at(-1)?.params, {
      objective: "",
      status: "paused",
      threadId: "fixture-thread"
    });
  });

  it("derives every native tool with exact parameter schemas and conservative annotations", async (t) => {
    const { client, requests } = await fixture(
      t,
      ({ reply }) => {
        reply({ ok: true });
      },
      { catalog: CATALOG }
    );
    const { tools } = await client.listTools();
    assert.ok(!tools.some((tool) => tool.name === "codex_call"));
    for (const method of CATALOG.oneOf.map(
      (entry) => entry.properties.method.enum[0]
    )) {
      const tool = tools.find(
        (item) => item.name === `codex_${method.replaceAll("/", "_")}`
      );
      assert.ok(tool, method);
      assert.ok(tool.description !== undefined);
      assert.ok(tool.annotations);
      assert.match(tool.description, new RegExp(method, "u"));
      assert.match(tool.description, /class: (?:read|mutating)/u);
      assert.match(tool.description, /writer/u);
      assert.equal(
        tool.annotations.destructiveHint,
        tool.annotations.readOnlyHint !== true
      );
    }
    const readTool = tools.find((tool) => tool.name === "codex_fs_readFile");
    assert.ok(readTool);
    assert.equal(readTool.annotations?.readOnlyHint, true);
    assert.deepEqual(readTool.inputSchema, CATALOG.oneOf[0].properties.params);
    const writeTool = tools.find((tool) => tool.name === "codex_config_write");
    assert.ok(writeTool);
    assert.equal(writeTool.annotations?.readOnlyHint, false);
    const schema = z
      .looseObject({
        $defs: z.looseObject({ Mode: z.unknown() }),
        properties: z.looseObject({
          mode: z.looseObject({ $ref: z.string() })
        })
      })
      .parse(writeTool.inputSchema);
    assert.deepEqual(schema.$defs.Mode, CATALOG.definitions.Mode);
    assert.equal(schema.properties.mode.$ref, "#/$defs/Mode");
    const read = await call(client, "codex_fs_readFile", { path: "/x" });
    assert.deepEqual(read.value, { ok: true });
    assert.deepEqual(requests.at(-1)?.params, { path: "/x" });
    const literal = await call(client, "codex_config_write", {
      mode: "#/definitions/literal"
    });
    assert.equal(literal.error, false);
    assert.deepEqual(requests.at(-1)?.params, {
      mode: "#/definitions/literal"
    });
    const before = requests.length;
    const invalid = await call(client, "codex_config_write", { mode: "c" });
    assert.equal(invalid.error, true);
    assert.equal(requests.length, before);
    await Promise.all(
      [
        ["codex_thread_delete", /native codex archive/u],
        [
          "codex_account_rateLimitResetCredit_consume",
          /separate direct human instruction/u
        ]
      ].map(async (entry) => {
        const [name, reason] = z
          .tuple([z.string(), z.instanceof(RegExp)])
          .parse(entry);
        const result = await call(client, name);
        assert.equal(result.error, true);
        assert.match(result.text, reason);
        assert.equal(requests.length, before);
      })
    );
    const listed = await call(client, "codex_methods", {
      method: "thread/read"
    });
    assert.equal(
      discoveredMethods.parse(listed.value)[0].tool,
      "codex_thread_read"
    );
  });

  it("discovers definition-free catalogs with namespace-boundary filtering", async (t) => {
    const { client } = await fixture(
      t,
      ({ reply }) => {
        reply({});
      },
      {
        catalog: {
          oneOf: ["fs/readFile", "fsSection/readFile"].map((method) => ({
            properties: {
              method: { enum: [method] },
              params: { type: "object" }
            }
          }))
        }
      }
    );
    await Promise.all(
      ["fs", "fs/"].map(async (prefix) => {
        const result = await call(client, "codex_methods", { prefix });
        assert.deepEqual(
          discoveredMethods.parse(result.value).map((entry) => entry.method),
          ["fs/readFile"]
        );
      })
    );
  });

  const invalidCatalogs: [string, Record<string, unknown>][] = [
    [
      "$defs",
      {
        $defs: { Invalid: 1 },
        oneOf: [{ properties: { method: { enum: ["future/read"] } } }]
      }
    ],
    [
      "definitions",
      {
        definitions: { Invalid: "bad" },
        oneOf: [{ properties: { method: { enum: ["future/read"] } } }]
      }
    ],
    [
      "property",
      {
        oneOf: [
          { properties: { extra: null, method: { enum: ["future/read"] } } }
        ]
      }
    ],
    [
      "dangling parameter reference",
      {
        definitions: {},
        oneOf: [
          {
            properties: {
              method: { enum: ["future/read"] },
              params: { $ref: "#/definitions/Missing" }
            }
          }
        ]
      }
    ]
  ];
  for (const [name, catalog] of invalidCatalogs) {
    it(`rejects a generated schema with an invalid ${name} value`, async (t) => {
      const { client, requests } = await fixture(
        t,
        ({ reply }) => {
          reply({});
        },
        {
          catalog: z.record(z.string(), z.unknown()).parse(catalog)
        }
      );
      const { tools } = await client.listTools();
      assert.ok(!tools.some((tool) => tool.name === "codex_future_read"));
      const result = await call(client, "codex_future_read", {});
      assert.equal(result.error, true);
      assert.equal(requests.length, 0);
    });
  }

  it("accepts boolean generated definitions and request properties", async (t) => {
    const { client, requests } = await fixture(
      t,
      ({ reply }) => {
        reply({ ok: true });
      },
      {
        catalog: {
          $defs: { Allowed: true, Denied: false },
          oneOf: [
            {
              properties: {
                denied: false,
                method: { enum: ["future/read"] },
                optional: true,
                params: { type: "object" }
              }
            }
          ]
        }
      }
    );
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "codex_future_read"));
    const result = await call(client, "codex_future_read", {});
    assert.equal(result.error, false);
    assert.deepEqual(result.value, { ok: true });
    assert.equal(requests.at(-1)?.method, "future/read");
  });

  it("preserves boolean property schema semantics in SDK-compatible input schemas", async (t) => {
    const { client, requests } = await fixture(
      t,
      ({ reply }) => {
        reply({ ok: true });
      },
      {
        catalog: {
          oneOf: [
            {
              properties: {
                method: { enum: ["future/json"] },
                params: {
                  properties: { denied: false, payload: true },
                  required: ["payload"],
                  type: "object"
                }
              },
              required: ["method", "params"],
              type: "object"
            }
          ]
        }
      }
    );
    const { tools } = await client.listTools();
    const tool = tools.find((entry) => entry.name === "codex_future_json");
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema.properties, {
      denied: { not: {} },
      payload: {}
    });
    const invalid = await call(client, "codex_future_json", {
      denied: null,
      payload: true
    });
    assert.equal(invalid.error, true);
    assert.equal(requests.length, 0);
    const valid = await call(client, "codex_future_json", {
      payload: ["native", { arbitrary: true }]
    });
    assert.equal(valid.error, false);
    assert.deepEqual(requests.at(-1)?.params, {
      payload: ["native", { arbitrary: true }]
    });
  });

  it("wraps null and union parameters without changing native validation or dispatch", async (t) => {
    const nullParams = { type: "null" };
    const unionParams = {
      oneOf: [
        {
          additionalProperties: false,
          properties: { mode: { const: "a" } },
          required: ["mode"],
          type: "object"
        },
        { type: "string" }
      ]
    };
    const { client, requests } = await fixture(
      t,
      ({ reply }) => {
        reply({ ok: true });
      },
      {
        catalog: {
          definitions: { Choice: unionParams },
          oneOf: [
            {
              properties: {
                method: { enum: ["future/null"] },
                params: nullParams
              },
              required: ["method", "params"],
              type: "object"
            },
            {
              properties: {
                method: { enum: ["future/union"] },
                params: { $ref: "#/definitions/Choice" }
              },
              required: ["method", "params"],
              type: "object"
            }
          ]
        }
      }
    );
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.find((tool) => tool.name === "codex_future_null")?.inputSchema
        .properties?.params,
      nullParams
    );
    assert.deepEqual(
      tools.find((tool) => tool.name === "codex_future_union")?.inputSchema
        .properties?.params,
      unionParams
    );
    const invalid = await call(client, "codex_future_null");
    assert.equal(invalid.error, true);
    assert.equal(requests.length, 0);
    const nil = await call(client, "codex_future_null", { params: null });
    assert.equal(nil.error, false);
    assert.equal(requests.at(-1)?.params, null);
    const union = await call(client, "codex_future_union", {
      params: { mode: "a" }
    });
    assert.equal(union.error, false);
    assert.deepEqual(requests.at(-1)?.params, { mode: "a" });
    const before = requests.length;
    const extra = await call(client, "codex_future_union", {
      params: { extra: true, mode: "a" }
    });
    assert.equal(extra.error, true);
    assert.equal(requests.length, before);
  });

  it("maps ambiguous and reserved names uniquely and stably across catalog changes", async (t) => {
    const methods = [
      "thread/goal/get",
      "a/b",
      "a_b",
      "compact",
      "methods",
      "mcp/tool",
      "method/new",
      `future/${"long".repeat(40)}`
    ];
    const { client, schemaFile } = await fixture(
      t,
      ({ reply }) => {
        reply({});
      },
      {
        catalog: {
          oneOf: methods.map((method) => ({
            properties: { method: { enum: [method] } }
          }))
        }
      }
    );
    const firstResult = await call(client, "codex_methods");
    const first = discoveredMethods.parse(firstResult.value);
    assert.equal(
      first.find((entry) => entry.method === "thread/goal/get")?.tool,
      "codex_thread_goal_get"
    );
    assert.equal(
      first.find((entry) => entry.method === "a/b")?.tool,
      "codex_a_b"
    );
    const names = first.map((entry) => entry.tool);
    assert.equal(new Set(names).size, methods.length);
    assert.ok(
      names.every((name) => name.length <= 128 && /^[A-Za-z0-9_]+$/u.test(name))
    );
    const schemas = z
      .looseObject({
        ClientRequest: z.looseObject({ oneOf: z.array(z.unknown()) })
      })
      .parse(JSON.parse(await readFile(schemaFile, "utf-8")));
    schemas.ClientRequest.oneOf.push({
      properties: { method: { enum: ["a-b"] } }
    });
    await writeFile(schemaFile, JSON.stringify(schemas));
    const secondResult = await call(client, "codex_methods");
    const second = discoveredMethods.parse(secondResult.value);
    assert.deepEqual(second.slice(0, first.length), first);
    const last = second.at(-1);
    assert.ok(last);
    assert.ok(!names.includes(last.tool));
  });

  it("propagates daemon active-turn and writer refusals without retrying", async (t) => {
    await Promise.all(
      ["thread/resume", "turn/start"].map(async (method) => {
        const { client, requests } = await fixture(
          t,
          ({ message, reply, ws }) => {
            if (message.method === method) {
              ws.send(
                JSON.stringify({
                  error: {
                    code: -32_600,
                    message: "Thread has an in-progress turn or active writer"
                  },
                  id: message.id
                })
              );
            } else if (message.method === "thread/read") {
              reply({ thread: { turns: [] } });
            } else {
              reply({});
            }
          }
        );
        const result = await call(client, "codex_send", {
          text: "next",
          thread_id: "fixture-thread"
        });
        assert.equal(result.error, true);
        assert.match(result.text, /in-progress turn or active writer/u);
        assert.deepEqual(
          requests
            .filter((request) => request.method !== "initialize")
            .map((request) => request.method),
          method === "thread/resume"
            ? ["thread/read", "thread/resume"]
            : ["thread/read", "thread/resume", "turn/start"]
        );
      })
    );
  });

  it("queues active sends and delivers fresh turns in order, buffering early completion", async (t) => {
    const threadId = "fixture-queued";
    const turns = [{ id: "active", status: "inProgress" }];
    const delivered: string[] = [];
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/read") {
          reply({ thread: { turns } });
        } else if (message.method === "turn/start") {
          const lastTurn = turns.at(-1);
          assert.ok(lastTurn);
          assert.notEqual(lastTurn.status, "inProgress");
          delivered.push(turnInput.parse(message.params).input[0].text);
          const turn = {
            id: `fresh-${delivered.length}`,
            status: "completed"
          };
          turns.push(turn);
          ws.send(
            JSON.stringify({
              method: "turn/completed",
              params: { threadId, turn }
            })
          );
          reply({ turn });
        } else {
          reply({});
        }
      }
    );
    const first = await call(client, "codex_send", {
      text: "first",
      thread_id: threadId
    });
    const second = await call(client, "codex_send", {
      text: "second",
      thread_id: threadId
    });
    assert.equal(queueReceipt.parse(first.value).status, "queued");
    assert.equal(queueReceipt.parse(second.value).status, "queued");
    assert.ok(queueReceipt.parse(first.value).id);
    assert.deepEqual(delivered, []);
    const { tools } = await client.listTools();
    const summaryTool = tools.find(
      ({ name }) => name === "codex_queue_summary"
    );
    assert.equal(summaryTool?.annotations?.readOnlyHint, true);
    assert.equal(summaryTool?.annotations?.openWorldHint, false);
    const beforeSummary = requests.length;
    const invalid = await call(client, "codex_queue_summary", {
      thread_id: " "
    });
    assert.equal(invalid.error, true);
    const empty = await call(client, "codex_queue_summary", {
      thread_id: "unknown-thread"
    });
    assert.deepEqual(empty.value, {
      counts: {},
      unfinished: [],
      exceptions: []
    });
    const pending = await call(client, "codex_queue_summary", {
      thread_id: threadId
    });
    const pendingSummary = z
      .strictObject({
        counts: z.strictObject({ queued: z.literal(2) }),
        unfinished: z.array(
          z.strictObject({
            id: z.string(),
            status: z.literal("queued"),
            waitingMs: z.number().int().nonnegative()
          })
        ),
        exceptions: z.array(z.never())
      })
      .parse(pending.value);
    assert.deepEqual(
      pendingSummary.unfinished.map(({ id }) => id),
      [queueReceipt.parse(first.value).id, queueReceipt.parse(second.value).id]
    );
    assert.ok(
      pendingSummary.unfinished[0].waitingMs >=
        pendingSummary.unfinished[1].waitingMs
    );
    assert.equal(requests.length, beforeSummary);
    assert.ok(!requests.some((request) => request.method === "turn/steer"));
    turns[0].status = "completed";
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "turn/completed",
          params: { threadId, turn: turns[0] }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(delivered.length, 2);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(delivered, ["first", "second"]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    const summary = await call(client, "codex_queue_summary", {
      thread_id: threadId
    });
    assert.deepEqual(summary.value, {
      counts: { completed: 2 },
      unfinished: [],
      exceptions: []
    });
    const receipt = await call(client, "codex_queue", {
      thread_id: threadId
    });
    assert.deepEqual(
      queueResult.parse(receipt.value).messages.map((record) => record.status),
      ["completed", "completed"]
    );
    assert.deepEqual(
      queueResult.parse(receipt.value).messages.map((record) => record.turnId),
      ["fresh-1", "fresh-2"]
    );
  });

  it("generated queue batches deliver acknowledged messages once in insertion order", async (t) => {
    let threadId = "";
    let turns = [{ id: "active", status: "inProgress" }];
    let delivered: string[] = [];
    let delayedCompletion = false;
    const { client, connections } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/read") {
          reply({ thread: { turns } });
        } else if (message.method === "turn/start") {
          assert.notEqual(turns.at(-1)?.status, "inProgress");
          delivered.push(turnInput.parse(message.params).input[0].text);
          const turn = {
            id: `fresh-${delivered.length}`,
            status: delayedCompletion ? "inProgress" : "completed"
          };
          turns.push(turn);
          if (!delayedCompletion) {
            ws.send(
              JSON.stringify({
                method: "turn/completed",
                params: { threadId, turn }
              })
            );
          }
          reply({ turn });
        } else {
          reply({});
        }
      }
    );
    const cases = [1, 2, 3, 5, 8].flatMap((size) =>
      [false, true].map((delayed) => ({ delayed, size }))
    );
    const checkBatch = async (batch: number) => {
      const { delayed, size } = cases[batch];
      delayedCompletion = delayed;
      threadId = `generated-queue-${size}-${delayed}`;
      turns = [{ id: "active", status: "inProgress" }];
      delivered = [];
      const messages = Array.from(
        { length: size },
        (_, index) => `message-${size}-${index}`
      );
      const enqueue = async (index: number) => {
        const result = await call(client, "codex_send", {
          text: messages[index],
          thread_id: threadId
        });
        assert.equal(queueReceipt.parse(result.value).status, "queued");
        if (index + 1 < messages.length) {
          await enqueue(index + 1);
        }
      };
      await enqueue(0);
      assert.deepEqual(delivered, []);
      turns[0].status = "completed";
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId, turn: turns[0] }
          })
        );
      }
      if (delayedCompletion) {
        const complete = async (index: number) => {
          await t.waitFor(
            () => {
              assert.equal(delivered.length, index + 1);
            },
            { timeout: 2000 }
          );
          const turn = turns.at(-1);
          assert.ok(turn);
          turn.status = "completed";
          for (const ws of connections) {
            ws.send(
              JSON.stringify({
                method: "turn/completed",
                params: { threadId, turn }
              })
            );
          }
          if (index + 1 < messages.length) {
            await complete(index + 1);
          }
        };
        await complete(0);
      }
      await t.waitFor(
        () => {
          assert.equal(connections.size, 0);
        },
        { timeout: 2000 }
      );
      assert.deepEqual(delivered, messages);
      const receipt = await call(client, "codex_queue", {
        thread_id: threadId
      });
      assert.deepEqual(
        queueResult.parse(receipt.value).messages.map(({ status }) => status),
        messages.map(() => "completed")
      );
      if (batch + 1 < cases.length) {
        await checkBatch(batch + 1);
      }
    };
    await checkBatch(0);
  });

  it("default steering queues and a known response.interrupt failure avoids explicit steering", async (t) => {
    const turns = [
      {
        error: {
          message: "unsupported websocket request type: response.interrupt"
        },
        id: "failed",
        status: "failed"
      },
      { id: "active", status: "inProgress" }
    ];
    const { client, requests } = await fixture(t, ({ message, reply }) => {
      reply(message.method === "thread/read" ? { thread: { turns } } : {});
    });
    const queued = await call(client, "codex_steer", {
      mode: "steer",
      text: "later",
      thread_id: "fixture"
    });
    assert.equal(queueReceipt.parse(queued.value).status, "queued");
    assert.match(
      queueReceipt.parse(queued.value).reason,
      /response.interrupt/u
    );
    assert.ok(
      !requests.some(
        (request) =>
          request.method === "turn/steer" || request.method === "turn/start"
      )
    );
    const cancelled = await call(client, "codex_queue", {
      action: "cancel",
      thread_id: "fixture"
    });
    assert.equal(
      queueResult.parse(cancelled.value).messages[0].status,
      "refused"
    );
    const summary = await call(client, "codex_queue_summary", {
      thread_id: "fixture"
    });
    assert.deepEqual(summary.value, {
      counts: { refused: 1 },
      unfinished: [],
      exceptions: [
        {
          id: queueReceipt.parse(queued.value).id,
          status: "refused",
          reason: "cancelled"
        }
      ]
    });
    assert.match(
      queueResult.parse(cancelled.value).messages[0].reason,
      /Cancelled/u
    );
  });

  it("detects unsupported steering responses and does not retry an ambiguous write", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "thread/read") {
        reply({
          thread: { turns: [{ id: "active", status: "inProgress" }] }
        });
      } else if (message.method === "turn/steer") {
        ws.send(
          JSON.stringify({
            error: {
              code: -32_000,
              message: "unsupported websocket request type: response.interrupt"
            },
            id: message.id
          })
        );
      } else {
        reply({});
      }
    });
    const refused = await call(client, "codex_steer", {
      mode: "steer",
      text: "now",
      thread_id: "fixture"
    });
    const refusal = z
      .looseObject({ status: z.string(), unsupportedInterrupt: z.boolean() })
      .parse(refused.value);
    assert.equal(refusal.status, "refused");
    assert.equal(refusal.unsupportedInterrupt, true);
    assert.equal(
      requests.filter((request) => request.method === "turn/steer").length,
      1
    );
    assert.ok(!requests.some((request) => request.method === "turn/start"));
    const later = await call(client, "codex_steer", {
      mode: "steer",
      text: "later",
      thread_id: "fixture"
    });
    assert.equal(statusResult.parse(later.value).status, "queued");
    assert.equal(
      requests.filter((request) => request.method === "turn/steer").length,
      1
    );
    await call(client, "codex_queue", {
      action: "cancel",
      thread_id: "fixture"
    });
  });

  it("unsupported-thread memory evicts the oldest IDs and retains recent queue fallbacks", async (t) => {
    const { client, requests } = await fixture(t, ({ message, reply, ws }) => {
      if (message.method === "thread/read") {
        reply({
          thread: {
            turns: [{ id: "active", status: "inProgress" }]
          }
        });
      } else if (
        message.method === "turn/interrupt" ||
        message.method === "turn/steer"
      ) {
        ws.send(
          JSON.stringify({
            error: {
              code: -32_000,
              message: "unsupported websocket request type: response.interrupt"
            },
            id: message.id
          })
        );
      } else {
        reply({});
      }
    });
    const threadIds = Array.from(
      { length: 129 },
      (_, index) => `thread-${index}`
    );
    const refuseThread = async (index: number) => {
      if (index < threadIds.length) {
        const threadId = threadIds[index];
        const interrupted = index === threadIds.length - 1 || index % 2 === 1;
        const refused = interrupted
          ? await call(client, "codex_interrupt", { thread_id: threadId })
          : await call(client, "codex_steer", {
              mode: "steer",
              text: "attempt",
              thread_id: threadId
            });
        assert.equal(statusResult.parse(refused.value).status, "refused");
        await refuseThread(index + 1);
      }
    };
    await refuseThread(0);
    const evicted = await call(client, "codex_steer", {
      mode: "steer",
      text: "retry",
      thread_id: threadIds[0]
    });
    assert.equal(statusResult.parse(evicted.value).status, "refused");
    assert.equal(
      requests.filter(
        ({ method, params }) =>
          method === "turn/steer" &&
          monitorParams.parse(params).threadId === threadIds[0]
      ).length,
      2
    );
    const recent = threadIds.at(-1);
    const queued = await call(client, "codex_steer", {
      mode: "steer",
      text: "queue instead",
      thread_id: recent
    });
    assert.equal(queueReceipt.parse(queued.value).status, "queued");
    assert.equal(
      requests.filter(
        ({ method, params }) =>
          method === "turn/interrupt" &&
          monitorParams.parse(params).threadId === recent
      ).length,
      1
    );
    assert.equal(
      requests.filter(
        ({ method, params }) =>
          method === "turn/steer" &&
          monitorParams.parse(params).threadId === recent
      ).length,
      0
    );
    await call(client, "codex_queue", {
      action: "cancel",
      thread_id: recent
    });
  });

  it("queue connection loss refuses undelivered messages without reconnecting", async (t) => {
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply }) => {
        reply(
          message.method === "thread/read"
            ? { thread: { turns: [{ id: "active", status: "inProgress" }] } }
            : {}
        );
      }
    );
    const queued = await call(client, "codex_send", {
      text: "later",
      thread_id: "fixture"
    });
    for (const ws of connections) {
      ws.close();
    }
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    const summary = await call(client, "codex_queue_summary", {
      thread_id: "fixture"
    });
    assert.deepEqual(summary.value, {
      counts: { refused: 1 },
      unfinished: [],
      exceptions: [
        {
          id: queueReceipt.parse(queued.value).id,
          status: "refused",
          reason: "connectionClosed"
        }
      ]
    });
    const receipt = await call(client, "codex_queue", {
      thread_id: "fixture"
    });
    assert.equal(
      queueResult.parse(receipt.value).messages[0].status,
      "refused"
    );
    assert.match(
      queueResult.parse(receipt.value).messages[0].reason,
      /connection closed/u
    );
    assert.ok(!requests.some((request) => request.method === "turn/start"));
  });

  for (const outcome of ["lost", "failed"] as const) {
    it(`queue summary distinguishes ${outcome} delivery without leaking payloads`, async (t) => {
      const threadId = `private-thread-${outcome}`;
      const text = "private-message-body";
      const turnId = "private-turn-id";
      const error = "private-upstream-error";
      let status = "inProgress";
      let currentId = "original";
      const { client, connections, requests } = await fixture(
        t,
        ({ message, reply, ws }) => {
          if (message.method === "thread/read") {
            reply({
              thread: {
                turns: [{ id: currentId, status, error: { message: error } }]
              }
            });
          } else if (message.method === "turn/start") {
            if (outcome === "lost") {
              ws.terminate();
            } else {
              currentId = turnId;
              status = "inProgress";
              reply({ turn: { id: turnId, status } });
            }
          } else {
            reply({});
          }
        }
      );
      const queued = await call(client, "codex_send", {
        thread_id: threadId,
        text
      });
      const { id } = queueReceipt.parse(queued.value);
      status = "completed";
      const wake = () => {
        for (const ws of connections) {
          ws.send(
            JSON.stringify({
              method: "turn/completed",
              params: { threadId, turn: { id: currentId, status } }
            })
          );
        }
      };
      wake();
      if (outcome === "failed") {
        await t.waitFor(
          async () => {
            const summary = await call(client, "codex_queue_summary", {
              thread_id: threadId
            });
            assert.deepEqual(summary.value, {
              counts: { started: 1 },
              unfinished: [{ id, status: "started" }],
              exceptions: []
            });
          },
          { timeout: 2000 }
        );
        status = "failed";
        wake();
      }
      const expected =
        outcome === "lost"
          ? {
              counts: { unconfirmed: 1 },
              unfinished: [
                { id, status: "unconfirmed", reason: "deliveryUnconfirmed" }
              ],
              exceptions: []
            }
          : {
              counts: { failed: 1 },
              unfinished: [],
              exceptions: [{ id, status: "failed", reason: "turnFailed" }]
            };
      await t.waitFor(
        async () => {
          const summary = await call(client, "codex_queue_summary", {
            thread_id: threadId
          });
          assert.deepEqual(summary.value, expected);
          for (const secret of [threadId, text, turnId, error]) {
            assert.ok(!summary.text.includes(secret));
          }
        },
        { timeout: 2000 }
      );
      assert.equal(
        requests.filter(({ method }) => method === "turn/start").length,
        1
      );
      assert.ok(!requests.some(({ method }) => method === "turn/steer"));
    });
  }

  const uncertainThreads: [string, Record<string, unknown>][] = [
    ["missing status", { turns: [{ id: "active" }] }],
    ["missing thread data", {}],
    ["active string status", { status: "active", turns: [] }],
    ["active object status", { status: { type: "active" }, turns: [] }],
    [
      "idle with an in-progress last turn",
      { status: "idle", turns: [{ id: "active", status: "inProgress" }] }
    ]
  ];
  for (const [name, initialThread] of uncertainThreads) {
    it(`send queues a turn while the native thread is ${name}`, async (t) => {
      let thread = initialThread;
      let started = 0;
      const { client, connections, requests } = await fixture(
        t,
        ({ message, reply }) => {
          if (message.method === "thread/read") {
            reply({ thread });
          } else if (message.method === "turn/start") {
            started += 1;
            reply({ turn: { id: "fresh" } });
          } else {
            reply({});
          }
        }
      );
      const result = await call(client, "codex_send", {
        text: "later",
        thread_id: "fixture"
      });
      assert.equal(started, 0);
      assert.equal(queueReceipt.parse(result.value).status, "queued");
      await t.waitFor(() => {
        assert.ok(
          requests.filter(({ method }) => method === "thread/read").length >= 2
        );
      });
      assert.equal(started, 0);
      assert.ok(!requests.some(({ method }) => method === "turn/start"));
      thread = { turns: [{ id: "active", status: "completed" }] };
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type: "idle" }, threadId: "fixture" }
          })
        );
      }
      await t.waitFor(() => {
        assert.equal(started, 1);
      });
    });
  }

  it("queue waits for known turn status and retains a started receipt", async (t) => {
    let turns: { id: string; status?: string }[] = [
      { id: "active", status: "inProgress" }
    ];
    let started = 0;
    let reads = 0;
    const { client, connections } = await fixture(t, ({ message, reply }) => {
      if (message.method === "thread/read") {
        reads += 1;
        reply({ thread: { turns } });
      } else if (message.method === "turn/start") {
        started += 1;
        const id = `fresh-${started}`;
        turns = [{ id }];
        reply({ turn: { id } });
      } else {
        reply({});
      }
    });
    const first = await call(client, "codex_send", {
      text: "first",
      thread_id: "fixture"
    });
    await call(client, "codex_send", {
      text: "second",
      thread_id: "fixture"
    });
    const wake = () => {
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type: "active" }, threadId: "fixture" }
          })
        );
      }
    };
    turns = [{ id: "active" }];
    let previousReads = reads;
    wake();
    await t.waitFor(() => {
      assert.ok(reads > previousReads);
    });
    assert.equal(started, 0);
    turns = [{ id: "active", status: "completed" }];
    wake();
    await t.waitFor(() => {
      assert.equal(started, 1);
    });
    previousReads = reads;
    wake();
    await t.waitFor(() => {
      assert.ok(reads > previousReads);
    });
    assert.equal(started, 1);
    const receipt = await call(client, "codex_queue", {
      thread_id: "fixture"
    });
    const record = queueResult
      .parse(receipt.value)
      .messages.find(({ id }) => id === queueReceipt.parse(first.value).id);
    assert.equal(record?.status, "started");
    turns = [{ id: "fresh-1", status: "completed" }];
    wake();
    await t.waitFor(() => {
      assert.equal(started, 2);
    });
  });

  it("queue writer refusal stops the batch without retrying or forcing another writer", async (t) => {
    let active = true;
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/read") {
          reply({
            thread: {
              turns: [
                { id: "active", status: active ? "inProgress" : "completed" }
              ]
            }
          });
        } else if (message.method === "turn/start") {
          ws.send(
            JSON.stringify({
              error: { code: -32_000, message: "active writer holds thread" },
              id: message.id
            })
          );
        } else {
          reply({});
        }
      }
    );
    const queued = await call(client, "codex_send", {
      text: "later",
      thread_id: "fixture"
    });
    const following = await call(client, "codex_send", {
      text: "following",
      thread_id: "fixture"
    });
    active = false;
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: "fixture",
            turn: { id: "active", status: "completed" }
          }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    const summary = await call(client, "codex_queue_summary", {
      thread_id: "fixture"
    });
    assert.deepEqual(summary.value, {
      counts: { refused: 2 },
      unfinished: [],
      exceptions: [
        {
          id: queueReceipt.parse(queued.value).id,
          status: "refused",
          reason: "startRejected"
        },
        {
          id: queueReceipt.parse(following.value).id,
          status: "refused",
          reason: "deliveryStopped"
        }
      ]
    });
    const receipt = await call(client, "codex_queue", {
      thread_id: "fixture"
    });
    assert.equal(
      queueResult.parse(receipt.value).messages[0].status,
      "refused"
    );
    assert.match(
      queueResult.parse(receipt.value).messages[0].reason,
      /active writer/u
    );
    assert.equal(
      requests.filter((request) => request.method === "turn/start").length,
      1
    );
  });

  it("queue rechecks a replacement active turn before delivery", async (t) => {
    let turns = [{ id: "original", status: "inProgress" }];
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply }) => {
        reply(message.method === "thread/read" ? { thread: { turns } } : {});
      }
    );
    await call(client, "codex_send", { text: "later", thread_id: "fixture" });
    const before = requests.filter(
      (request) => request.method === "thread/read"
    ).length;
    turns = [
      { id: "original", status: "completed" },
      { id: "replacement", status: "inProgress" }
    ];
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "turn/completed",
          params: { threadId: "fixture", turn: turns[0] }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.ok(
          requests.filter((request) => request.method === "thread/read")
            .length > before
        );
      },
      { timeout: 2000 }
    );
    assert.ok(!requests.some((request) => request.method === "turn/start"));
    const receipt = await call(client, "codex_queue", {
      action: "cancel",
      thread_id: "fixture"
    });
    assert.equal(
      queueResult.parse(receipt.value).messages[0].status,
      "refused"
    );
  });

  it("refused server-initiated requests cannot wake queue delivery", async (t) => {
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply }) => {
        if (message.error === undefined || message.error === null) {
          reply(
            message.method === "thread/read"
              ? {
                  thread: { turns: [{ id: "active", status: "inProgress" }] }
                }
              : {}
          );
        }
      }
    );
    await call(client, "codex_send", { text: "later", thread_id: "fixture" });
    const before = requests.filter(
      (request) => request.method === "thread/read"
    ).length;
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          id: "server-completion",
          method: "turn/completed",
          params: {
            threadId: "fixture",
            turn: { id: "active", status: "completed" }
          }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.ok(
          requests.some(
            (request) =>
              request.id === "server-completion" &&
              z
                .looseObject({ code: z.number().optional() })
                .optional()
                .parse(request.error)?.code === -32_601
          )
        );
      },
      { timeout: 2000 }
    );
    assert.equal(
      requests.filter((request) => request.method === "thread/read").length,
      before
    );
    await call(client, "codex_queue", {
      action: "cancel",
      thread_id: "fixture"
    });
  });

  it("an idle send waiting for completion permits authorized interruption of its active turn", async (t) => {
    let active = false;
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply }) => {
        if (message.method === "thread/read") {
          reply({
            thread: {
              turns: active ? [{ id: "active", status: "inProgress" }] : []
            }
          });
        } else if (message.method === "turn/start") {
          active = true;
          reply({ turn: { id: "active" } });
        } else if (message.method === "turn/interrupt") {
          active = false;
          for (const ws of connections) {
            ws.send(
              JSON.stringify({
                method: "turn/completed",
                params: {
                  threadId: "fixture",
                  turn: { id: "active", status: "interrupted" }
                }
              })
            );
          }
          reply({});
        } else {
          reply({});
        }
      }
    );
    const sending = call(client, "codex_send", {
      text: "now",
      thread_id: "fixture",
      wait_seconds: 2
    });
    await t.waitFor(
      () => {
        assert.ok(requests.some((request) => request.method === "turn/start"));
      },
      { timeout: 2000 }
    );
    const interrupted = await call(client, "codex_interrupt", {
      thread_id: "fixture"
    });
    assert.equal(statusResult.parse(interrupted.value).status, "interrupted");
    const sent = await sending;
    assert.equal(statusResult.parse(sent.value).status, "interrupted");
  });

  it("validates native parameters and keeps non-client directions discovery-only", async (t) => {
    const { client, requests } = await fixture(
      t,
      ({ reply }) => {
        reply({ ok: true });
      },
      {
        catalog: CATALOG,
        clientNotifications: direction("initialized"),
        serverNotifications: direction("thread/status/changed"),
        serverRequests: direction("item/commandExecution/requestApproval")
      }
    );
    await Promise.all(
      [
        ["codex_config_write", { mode: "invalid" }],
        ["codex_fs_readFile", {}],
        ["codex_fs_readFile", { path: 2 }],
        ["codex_initialized", {}],
        ["codex_item_commandExecution_requestApproval", {}],
        ["codex_thread_status_changed", {}],
        ["codex_absent_method", {}]
      ].map(async (entry) => {
        const [name, args] = z
          .tuple([z.string(), z.record(z.string(), z.unknown())])
          .parse(entry);
        const result = await call(client, name, args);
        assert.equal(result.error, true);
        assert.equal(requests.length, 0);
      })
    );
    await Promise.all(
      [
        ["serverRequest", "item/commandExecution/requestApproval"],
        ["serverNotification", "thread/status/changed"],
        ["clientNotification", "initialized"]
      ].map(async ([kind, method]) => {
        const result = await call(client, "codex_methods", { kind, method });
        assert.equal(
          discoveredMethods.parse(result.value)[0].tool,
          "discovery_only"
        );
      })
    );
    const valid = await call(client, "codex_config_write", {
      extra: true,
      mode: "b"
    });
    assert.deepEqual(valid.value, { ok: true });
    assert.deepEqual(requests.at(-1)?.params, { extra: true, mode: "b" });
  });

  it("refreshes native tools and notifications on version and same-version schema changes", async (t) => {
    const { client, generatedFile, requests, schemaFile, versionFile } =
      await fixture(
        t,
        ({ reply }) => {
          reply({ ok: true });
        },
        {
          catalog: {
            ...CATALOG,
            definitions: {
              ...CATALOG.definitions,
              Unrelated: {
                description: "unrelated".repeat(10_000),
                type: "string"
              }
            }
          }
        }
      );
    let changes = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changes += 1;
    });
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, true);
    const before = await call(client, "codex_methods", {
      method: "config/write"
    });
    const beforeParams = z
      .array(
        z.looseObject({
          params: z.looseObject({ $defs: z.record(z.string(), z.unknown()) })
        })
      )
      .parse(before.value)[0].params;
    assert.ok(JSON.stringify(beforeParams).length < 1000);
    assert.equal(beforeParams.$defs.Unrelated, undefined);
    const schemas = z
      .looseObject({
        ClientRequest: z.looseObject({
          definitions: z.looseObject({
            Mode: z.looseObject({ enum: z.array(z.string()) })
          }),
          oneOf: z.array(
            z.looseObject({
              properties: z.looseObject({
                method: z.looseObject({ enum: z.array(z.string()) })
              })
            })
          )
        })
      })
      .parse(JSON.parse(await readFile(schemaFile, "utf-8")));
    schemas.ClientRequest.definitions.Mode.enum.push("future");
    schemas.ClientRequest.oneOf.push(
      {
        properties: {
          method: { enum: ["future/new"] },
          params: {
            additionalProperties: false,
            properties: { count: { minimum: 1, type: "integer" } },
            required: ["count"],
            type: "object"
          }
        },
        required: ["method", "params"],
        type: "object"
      },
      {
        properties: {
          method: { enum: ["command/exec/newNative"] },
          params: { type: "object" }
        },
        required: ["method", "params"],
        type: "object"
      }
    );
    await writeFile(schemaFile, JSON.stringify(schemas));
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "codex_future_new"));
    await t.waitFor(() => {
      assert.equal(changes, 1);
    });
    const discoveryGenerations = await readFile(generatedFile, "utf-8");
    const updated = await call(client, "codex_config_write", {
      mode: "future"
    });
    assert.equal(updated.error, false);
    const requestCount = requests.length;
    const invalid = await call(client, "codex_future_new", {
      count: 0,
      extra: true
    });
    assert.equal(invalid.error, true);
    assert.equal(requests.length, requestCount);
    const future = await call(client, "codex_future_new", { count: 1 });
    assert.equal(future.error, false);
    const futureCommand = await call(
      client,
      "codex_command_exec_newNative",
      {}
    );
    assert.equal(futureCommand.error, false);
    assert.equal(requests.at(-1)?.method, "command/exec/newNative");
    assert.equal(await readFile(generatedFile, "utf-8"), discoveryGenerations);
    await client.listTools();
    assert.equal(changes, 1);
    const beforeVersionChange = await readFile(generatedFile, "utf-8");
    await writeFile(versionFile, "fixture-cli 2");
    const versionChanged = await call(client, "codex_config_write", {
      mode: "future"
    });
    assert.equal(versionChanged.error, false);
    await t.waitFor(() => {
      assert.equal(changes, 2);
    });
    assert.equal(
      await readFile(generatedFile, "utf-8"),
      `${beforeVersionChange}generated\n`
    );
    schemas.ClientRequest.oneOf = schemas.ClientRequest.oneOf.filter(
      (entry) => entry.properties.method.enum[0] !== "future/new"
    );
    await writeFile(schemaFile, JSON.stringify(schemas));
    const removed = await client.listTools();
    assert.ok(!removed.tools.some((tool) => tool.name === "codex_future_new"));
    const refused = await call(client, "codex_future_new", { count: 1 });
    assert.equal(refused.error, true);
  });

  it("refuses policy-blocked calls before parameter validation or daemon access even without the CLI", async (t) => {
    const blockedMethods = [
      "thread/archive",
      "thread/unarchive",
      "thread/delete"
    ];
    const { client, requests, versionFile } = await fixture(
      t,
      ({ reply }) => {
        reply({});
      },
      {
        catalog: {
          oneOf: [
            CATALOG.oneOf[0],
            ...blockedMethods.map((method) => ({
              properties: {
                method: { enum: [method] },
                params: {
                  properties: { threadId: { type: "string" } },
                  required: ["threadId"],
                  type: "object"
                }
              },
              required: ["method", "params"],
              type: "object"
            })),
            ...direction("account/rateLimitResetCredit/consume").oneOf
          ]
        }
      }
    );
    const cases = [
      ...blockedMethods.map(
        (method) => [method, /native codex archive/u] as const
      ),
      [
        "account/rateLimitResetCredit/consume",
        /separate direct human instruction/u
      ]
    ] as const;
    const checkRefusals = async () =>
      await Promise.all(
        cases.map(async ([method, reason]) => {
          const result = await call(
            client,
            `codex_${method.replaceAll("/", "_")}`,
            { threadId: 42 }
          );
          assert.equal(result.error, true, method);
          assert.match(result.text, reason, method);
        })
      );
    await checkRefusals();
    await rm(versionFile);
    await checkRefusals();
    const nativeRead = await call(client, "codex_fs_readFile", { path: "/x" });
    assert.equal(nativeRead.error, true);
    assert.equal(requests.length, 0);
  });

  it("rejects discovery after valid generation fails catalog derivation", async (t) => {
    const { client, schemaFile } = await fixture(
      t,
      ({ reply }) => {
        reply({});
      },
      {
        catalog: CATALOG
      }
    );
    const before = await client.listTools();
    const schemas = z
      .looseObject({
        ClientRequest: z.looseObject({ oneOf: z.array(z.unknown()) })
      })
      .parse(JSON.parse(await readFile(schemaFile, "utf-8")));
    const method = { properties: { method: { enum: ["future/duplicate"] } } };
    schemas.ClientRequest.oneOf.push(method, method);
    await writeFile(schemaFile, JSON.stringify(schemas));
    const discovery = await call(client, "codex_methods");
    assert.equal(discovery.error, true);
    assert.match(discovery.text, /Duplicated native tool name/u);
    const after = await client.listTools();
    assert.deepEqual(after.tools, before.tools);
  });

  it("cancels native calls during schema refresh before opening a socket", async (t) => {
    const { client, requests, versionFile } = await fixture(
      t,
      ({ reply }) => {
        reply({});
      },
      { catalog: CATALOG }
    );
    await writeFile(versionFile, "fixture-cli 2");
    const controller = new AbortController();
    const pending = client.callTool(
      { arguments: { mode: "a" }, name: "codex_config_write" },
      undefined,
      { signal: controller.signal }
    );
    const rejected = assert.rejects(pending);
    controller.abort(new Error("Fixture cancellation"));
    await rejected;
    await client.listTools();
    assert.equal(requests.length, 0);
  });

  it("cancellation closes a stalled native initialize connection without dispatching", async (t) => {
    const { client, connections, requests } = await fixture(t, () => {}, {
      catalog: CATALOG,
      failInitialize: true
    });
    const controller = new AbortController();
    const pending = client.callTool(
      { arguments: { mode: "a" }, name: "codex_config_write" },
      undefined,
      { signal: controller.signal }
    );
    const rejected = assert.rejects(pending);
    await t.waitFor(
      () => {
        assert.equal(requests.length, 1);
      },
      { timeout: 2000 }
    );
    controller.abort(new Error("Fixture cancellation"));
    await rejected;
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      requests.map((request) => request.method),
      ["initialize"]
    );
  });

  const commandCatalog = {
    oneOf: [
      "command/exec",
      "command/exec/write",
      "command/exec/resize",
      "command/exec/terminate",
      "fs/watch",
      "fs/unwatch"
    ].map((method) => ({
      properties: { method: { enum: [method] }, params: { type: "object" } },
      required: ["method", "params"],
      type: "object"
    }))
  };

  it("forwards a null process ID for buffered commands", async (t) => {
    const expected = { exitCode: 0, stderr: "", stdout: "fixture" };
    const { client, connections, requests } = await fixture(
      t,
      ({ reply }) => {
        reply(expected);
      },
      { catalog: commandCatalog }
    );
    const result = await call(client, "codex_command_exec", {
      command: ["fixture"],
      processId: null,
      timeoutMs: 1000
    });
    assert.equal(result.error, false);
    assert.deepEqual(result.value, expected);
    assert.deepEqual(requests.at(-1)?.params, {
      command: ["fixture"],
      processId: null,
      timeoutMs: 1000
    });
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  it("keeps interactive command follow-ups on their originating connection and returns streamed output", async (t) => {
    let owner: WebSocket | undefined;
    let complete: ((value: unknown) => void) | undefined;
    const { client, connections, requests } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "command/exec") {
          owner = ws;
          complete = reply;
        } else {
          assert.equal(ws, owner);
          reply({});
          if (message.method === "command/exec/terminate") {
            ws.send(
              JSON.stringify({
                method: "command/exec/outputDelta",
                params: {
                  capReached: false,
                  deltaBase64: "Zml4dHVyZQ==",
                  processId: "fixture-process",
                  stream: "stdout"
                }
              })
            );
            complete?.({ exitCode: 0, stderr: "", stdout: "" });
          }
        }
      },
      { catalog: commandCatalog }
    );
    const execution = call(client, "codex_command_exec", {
      command: ["fixture"],
      processId: "fixture-process",
      streamStdin: true,
      streamStdoutStderr: true
    });
    await t.waitFor(
      () => {
        assert.ok(owner !== undefined);
      },
      { timeout: 2000 }
    );
    const written = await call(client, "codex_command_exec_write", {
      deltaBase64: "eA==",
      processId: "fixture-process"
    });
    assert.equal(written.error, false);
    const resized = await call(client, "codex_command_exec_resize", {
      processId: "fixture-process",
      size: { cols: 80, rows: 24 }
    });
    assert.equal(resized.error, false);
    const terminated = await call(client, "codex_command_exec_terminate", {
      processId: "fixture-process"
    });
    assert.equal(terminated.error, false);
    const result = await execution;
    assert.equal(result.error, false);
    assert.equal(
      z
        .looseObject({
          notifications: z.array(
            z.looseObject({
              params: z.looseObject({ deltaBase64: z.string() })
            })
          )
        })
        .parse(result.value).notifications[0].params.deltaBase64,
      "Zml4dHVyZQ=="
    );
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    assert.equal(
      requests.filter((request) => request.method === "initialize").length,
      1
    );
    const absent = await call(client, "codex_command_exec_write", {
      processId: "fixture-process"
    });
    assert.equal(absent.error, true);
    assert.equal(connections.size, 0);
  });

  it("cancelling an active native command releases its connection and process identifier", async (t) => {
    const { client, connections, requests } = await fixture(t, () => {}, {
      catalog: commandCatalog
    });
    const controller = new AbortController();
    const pending = client.callTool(
      {
        arguments: {
          command: ["fixture"],
          disableTimeout: true,
          processId: "fixture-cancel"
        },
        name: "codex_command_exec"
      },
      undefined,
      { signal: controller.signal }
    );
    const rejected = assert.rejects(pending);
    await t.waitFor(
      () => {
        assert.ok(
          requests.some((request) => request.method === "command/exec")
        );
      },
      { timeout: 2000 }
    );
    controller.abort(new Error("Fixture cancellation"));
    await rejected;
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    const absent = await call(client, "codex_command_exec_write", {
      processId: "fixture-cancel"
    });
    assert.equal(absent.error, true);
    assert.equal(connections.size, 0);
    assert.equal(
      requests.filter((request) => request.method === "command/exec").length,
      1
    );
  });

  it("keeps watch notifications live until native unwatch or MCP transport closure", async (t) => {
    let owner: WebSocket | undefined;
    const { client, connections } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "fs/watch") {
          owner = ws;
        } else {
          assert.equal(ws, owner);
        }
        reply({});
      },
      { catalog: commandCatalog }
    );
    const events = [];
    client.setNotificationHandler(
      LoggingMessageNotificationSchema,
      ({ params }) => {
        events.push(params.data);
      }
    );
    const started = await call(client, "codex_fs_watch", {
      path: "/fixture",
      watchId: "fixture-watch"
    });
    assert.equal(started.error, false);
    assert.equal(connections.size, 1);
    z.instanceof(WebSocket)
      .parse(owner)
      .send(
        JSON.stringify({
          method: "fs/changed",
          params: { paths: ["/fixture"], watchId: "fixture-watch" }
        })
      );
    await t.waitFor(
      () => {
        assert.equal(events.length, 1);
      },
      { timeout: 2000 }
    );
    const removed = await call(client, "codex_fs_unwatch", {
      watchId: "fixture-watch"
    });
    assert.equal(removed.error, false);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    const watched = await call(client, "codex_fs_watch", {
      path: "/fixture",
      watchId: "fixture-watch"
    });
    assert.equal(watched.error, false);
    await client.close();
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("retains the last catalog atomically after a failed refresh and refuses stale validation", async (t) => {
    const { client, requests, schemaFile } = await fixture(
      t,
      ({ reply }) => {
        reply({});
      },
      { catalog: CATALOG }
    );
    const before = await client.listTools();
    await writeFile(schemaFile, "invalid fixture schema");
    const after = await client.listTools();
    assert.deepEqual(after.tools, before.tools);
    const result = await call(client, "codex_fs_readFile", { path: "/x" });
    assert.equal(result.error, true);
    assert.equal(requests.length, 0);
  });
};

const monitor = (
  context: import("node:test").TestContext,
  socket: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
) => {
  const child = spawn(process.execPath, [monitorPath, ...args], {
    env: {
      ...process.env,
      CODEX_APP_SERVER_MONITOR_STATUSES: "",
      CODEX_APP_SERVER_MONITOR_THREADS: "",
      CODEX_APP_SERVER_SOCKET: socket,
      ...env
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const events: Record<string, unknown>[] = [];
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on(
    "line",
    (line) => {
      if (line !== "") {
        const event: unknown = JSON.parse(line);
        events.push(z.record(z.string(), z.unknown()).parse(event));
      }
    }
  );
  const exited = once(child, "close");
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    await exited;
  });
  return { child, events, exited };
};

const monitorAtStartup = async (
  context: import("node:test").TestContext,
  {
    requests,
    socket,
    wsServer
  }: Pick<
    Awaited<ReturnType<typeof socketFixture>>,
    "requests" | "socket" | "wsServer"
  >,
  args: string[],
  delayConnection = true
) => {
  const startedAt = performance.now();
  const connected = once(wsServer, "connection", {
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(10_000)])
  });
  const preload = encodeURIComponent(
    'import { setTimeout } from "node:timers/promises"; await setTimeout(1200);'
  );
  const running = monitor(
    context,
    socket,
    args,
    delayConnection
      ? {
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,${preload}`
        }
      : {}
  );
  context.after(() => {
    context.diagnostic(
      `Monitor requests: ${requests.map(({ method }) => method).join(", ")}`
    );
  });
  await Promise.race([
    connected,
    running.exited.then(([code, signal]) =>
      assert.fail(`Monitor exited before connecting: ${code ?? signal}`)
    )
  ]);
  context.diagnostic(
    `Monitor connected after ${Math.round(performance.now() - startedAt)} ms`
  );
  return running;
};

const monitorTests = (it: RegisterTest) => {
  it("source monitor watches configured native transitions and classifies terminal failures", async (t) => {
    let status = "active";
    let turn: FixtureTurn = { id: "initial", status: "inProgress" };
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        reply(
          message.method === "thread/read"
            ? { thread: { status: { type: status } } }
            : { data: [turn] }
        );
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events[0]?.status, "active");
      },
      {
        timeout: 2000
      }
    );
    const notify = (params: Record<string, unknown>) => {
      for (const ws of connections) {
        ws.send(JSON.stringify({ method: "thread/status/changed", params }));
      }
    };
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          id: "server-status",
          method: "thread/status/changed",
          params: { status: { type: "systemError" }, threadId: "watched" }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.ok(
          requests.some(
            (request) =>
              request.id === "server-status" &&
              z
                .looseObject({ code: z.number().optional() })
                .optional()
                .parse(request.error)?.code === -32_601
          )
        );
      },
      { timeout: 2000 }
    );
    assert.equal(events.length, 1);
    notify({ status: { type: "idle" }, threadId: "other" });
    status = "idle";
    turn = {
      error: { message: "fixture failure" },
      id: "initial",
      status: "failed"
    };
    notify({ status: { type: "idle" }, threadId: "watched" });
    await t.waitFor(
      () => {
        assert.equal(events.length, 3);
      },
      { timeout: 2000 }
    );
    notify({ status: { type: "idle" }, threadId: "watched" });
    notify({ status: { type: "notLoaded" }, threadId: "watched" });
    notify({ status: { type: "systemError" }, threadId: "watched" });
    await t.waitFor(
      () => {
        assert.equal(events.length, 4);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      events.map((event) => event.status),
      ["active", "failed", "idle", "systemError"]
    );
    assert.equal(events.at(-1)?.previous, "notLoaded");
    assert.equal(events[1].turnId, "initial");
    assert.ok(events.every((event) => event.threadId === "watched"));
    assert.ok(
      requests.every(
        (request) =>
          (request.error !== undefined && request.error !== null) ||
          [
            "initialize",
            "thread/read",
            "thread/turns/list",
            "thread/items/list"
          ].includes(request.method ?? "")
      )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor excludes unloaded activity while preserving subsequent failure events", async (t) => {
    let turn: { id: string; status: string; error: object } | null = null;
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        reply(
          message.method === "thread/read"
            ? { thread: { status: { type: "notLoaded" } } }
            : { data: turn === null ? [] : [turn] }
        );
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.ok(requests.some((request) => request.method === "thread/read"));
      },
      { timeout: 2000 }
    );
    assert.equal(events.length, 0);
    const [owner] = connections;
    turn = {
      error: { code: "model_not_found" },
      id: "after-unload",
      status: "failed"
    };
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: { type: "idle" }, threadId: "watched" }
      })
    );
    await t.waitFor(
      () => {
        assert.equal(events.length, 1);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      events.map(({ event, previous, status }) => ({
        event,
        previous,
        status
      })),
      [{ event: "turnError", previous: "notLoaded", status: "failed" }]
    );
    assert.equal(
      z.looseObject({ code: z.string() }).parse(events[0].error).code,
      "model_not_found"
    );
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: { type: "notLoaded" }, threadId: "watched" }
      })
    );
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "watched",
          turn: {
            error: { message: "fixture terminal failure" },
            id: "later-failure",
            status: "failed"
          }
        }
      })
    );
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.equal(events[1].event, "turnError");
    assert.equal(events[1].previous, "notLoaded");
    assert.equal(events[1].status, "failed");
    assert.equal(events[1].turnId, "later-failure");
    assert.ok(
      requests
        .filter((request) => request.method === "thread/turns/list")
        .every(
          (request) =>
            z.looseObject({ itemsView: z.string() }).parse(request.params)
              .itemsView === "notLoaded"
        )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor status filters and startup deadlines preserve read-only behavior", async (t) => {
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ reply }) => {
        reply({
          thread: {
            name: "Synthetic selection",
            status: { type: "idle" },
            turns: []
          }
        });
      }
    );
    const { events, exited } = monitor(t, socket, [
      "--include-initial",
      "--thread",
      "watched",
      "--status",
      "systemError",
      "--timeout-seconds",
      "0.4"
    ]);
    await t.waitFor(
      () => {
        assert.ok(requests.some((request) => request.method === "thread/read"));
      },
      { timeout: 2000 }
    );
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type: "systemError" }, threadId: "watched" }
        })
      );
    }
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(
      events.map((event) => event.status),
      ["systemError"]
    );
  });

  it("wildcard monitor snapshots every loaded page and reports distinct turn errors without unchanged events", async (t) => {
    const error = {
      code: "model_not_found",
      message: "Fixture model is absent"
    };
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        if (message.method === "thread/loaded/list") {
          reply(
            (monitorParams.parse(message.params).cursor ?? "") === ""
              ? { data: ["first"], nextCursor: "next-page" }
              : { data: ["second", "third"], nextCursor: null }
          );
        } else if (message.method === "thread/read") {
          reply({
            thread: {
              status: {
                type:
                  monitorParams.parse(message.params).threadId === "third"
                    ? "systemError"
                    : "idle"
              }
            }
          });
        } else {
          reply({
            data:
              monitorParams.parse(message.params).threadId === "second"
                ? [{ error, id: "initial-failure", status: "failed" }]
                : []
          });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "*",
      "--status",
      "idle",
      "--status",
      "failed",
      "--status",
      "systemError"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 3);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      requests
        .filter((request) => request.method === "thread/loaded/list")
        .map((request) => request.params),
      [{}, { cursor: "next-page" }]
    );
    assert.deepEqual(
      events
        .filter((event) => event.event === "threadStatus")
        .map((event) => event.threadId),
      ["first", "second", "third"]
    );
    const [owner] = connections;
    for (const threadId of ["first", "second", "third"]) {
      owner.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: {
            status: { type: threadId === "third" ? "systemError" : "idle" },
            threadId
          }
        })
      );
    }
    for (const turnId of [
      "later-failure",
      "consecutive-failure",
      "consecutive-failure"
    ]) {
      owner.send(
        JSON.stringify({
          method: "error",
          params: { error, threadId: "second", turnId, willRetry: false }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(events.length, 5);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      events
        .filter((event) => event.event === "turnError")
        .map((event) => event.turnId),
      ["later-failure", "consecutive-failure"]
    );
    assert.ok(
      events
        .filter((event) => event.event === "turnError")
        .every(
          (event) =>
            z.looseObject({ code: z.string() }).parse(event.error).code ===
            "model_not_found"
        )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it(
    "monitor deduplicates snapshot failures across an older startup notification backlog",
    { timeout: 10_000 },
    async (t) => {
      const error = {
        code: "model_not_found",
        message: "Fixture model is absent"
      };
      let injected = false;
      const startupFixture = await socketFixture(
        t,
        ({ message, reply, connections: targets }) => {
          if (message.method === "thread/turns/list") {
            if (!injected) {
              injected = true;
              const [owner] = targets;
              for (const id of ["older", "newer", "older"]) {
                owner.send(
                  JSON.stringify({
                    method: "turn/completed",
                    params: {
                      threadId: "watched",
                      turn: { error, id, status: "failed" }
                    }
                  })
                );
              }
            }
            reply({ data: [{ error, id: "newer", status: "failed" }] });
          } else {
            reply({ thread: { status: "idle" } });
          }
        }
      );
      const { connections } = startupFixture;
      const { child, events, exited } = await monitorAtStartup(
        t,
        startupFixture,
        ["--include-unnamed", "--include-initial", "--thread", "watched"]
      );
      await t.waitFor(() => {
        assert.equal(events.length, 3);
      });
      assert.equal(events[0].event, "threadStatus");
      assert.equal(events[0].previous, null);
      assert.equal(events[0].status, "idle");
      assert.deepEqual(
        events
          .filter((event) => event.event === "turnError")
          .map((event) => event.turnId),
        ["older", "newer"]
      );
      const [owner] = connections;
      for (const id of ["newer", "future", "newer"]) {
        owner.send(
          JSON.stringify({
            method: "turn/completed",
            params: {
              threadId: "watched",
              turn: { error, id, status: "failed" }
            }
          })
        );
      }
      owner.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: "idle", threadId: "watched" }
        })
      );
      await t.waitFor(() => {
        assert.equal(events.length, 4);
      });
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(
        events
          .filter((event) => event.event === "turnError")
          .map((event) => event.turnId),
        ["older", "newer", "future"]
      );
      await t.waitFor(() => {
        assert.equal(connections.size, 0);
      });
    }
  );

  for (const includePreviousNotLoaded of [false, true]) {
    it(
      `monitor selects unloaded terminal successes separately and retains fresh failures: ${includePreviousNotLoaded}`,
      { timeout: 10_000 },
      async (t) => {
        let turn: FixtureTurn = {
          completedAt: 0,
          id: "historical",
          items: [],
          status: "failed"
        };
        let name: string | null = null;
        const startupFixture = await socketFixture(t, ({ message, reply }) => {
          reply(
            message.method === "thread/read"
              ? { thread: { name, status: { type: "notLoaded" } } }
              : {
                  data:
                    message.method === "thread/loaded/list"
                      ? ["watched"]
                      : [turn]
                }
          );
        });
        const { connections, requests } = startupFixture;
        const { child, events, exited } = await monitorAtStartup(
          t,
          startupFixture,
          [
            "--include-unnamed",
            "--thread",
            "*",
            ...(includePreviousNotLoaded
              ? ["--include-previous-not-loaded"]
              : [])
          ]
        );
        await t.waitFor(() => {
          assert.ok(requests.some(({ method }) => method === "thread/read"));
        });
        assert.equal(events.length, 0);
        const [owner] = connections;
        const terminal = (completed: unknown) => {
          owner.send(
            JSON.stringify({
              method: "turn/completed",
              params: { threadId: "watched", turn: completed }
            })
          );
        };
        terminal({
          id: "loaded-result",
          items: [
            {
              phase: "final_answer",
              text: "Synthetic loaded result",
              type: "agentMessage"
            }
          ],
          status: "completed"
        });
        turn = {
          error: { message: "Synthetic failure" },
          id: "fresh-failure",
          items: [
            {
              phase: "commentary",
              text: "Synthetic progress",
              type: "agentMessage"
            }
          ],
          status: "failed"
        };
        terminal(turn);
        terminal(turn);
        await t.waitFor(() => {
          assert.equal(events.length, includePreviousNotLoaded ? 2 : 1);
        });
        assert.equal(events.at(-1)?.event, "turnError");
        assert.equal(events.at(-1)?.previous, "notLoaded");
        assert.equal(events.at(-1)?.finalMessage, null);
        assert.equal(events.at(-1)?.threadName, null);
        assert.deepEqual(events.at(-1)?.error, {
          message: "Synthetic failure"
        });
        if (includePreviousNotLoaded) {
          assert.equal(events[0].event, "turnCompleted");
          assert.equal(events[0].previous, "notLoaded");
          assert.equal(events[0].finalMessage, "Synthetic loaded result");
        }
        name = "Synthetic renamed session";
        turn = {
          error: { message: "Synthetic distinct failure" },
          id: "distinct-failure",
          items: [],
          status: "failed"
        };
        terminal(turn);
        owner.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type: "systemError" }, threadId: "watched" }
          })
        );
        await t.waitFor(() => {
          assert.equal(events.length, includePreviousNotLoaded ? 4 : 3);
        });
        assert.equal(events.at(-2)?.turnId, "distinct-failure");
        assert.equal(events.at(-2)?.finalMessage, null);
        assert.equal(events.at(-2)?.threadName, name);
        assert.equal(events.at(-1)?.status, "systemError");
        assert.equal(events.at(-1)?.previous, "notLoaded");
        assert.equal(events.at(-1)?.threadName, name);
        owner.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type: "notLoaded" }, threadId: "watched" }
          })
        );
        owner.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type: "idle" }, threadId: "watched" }
          })
        );
        await t.waitFor(() => {
          assert.equal(
            requests.filter(({ method }) => method === "thread/turns/list")
              .length,
            2
          );
        });
        await t.waitFor(() => {
          assert.equal(events.length, includePreviousNotLoaded ? 5 : 3);
        });
        assert.equal(
          events.filter(({ turnId }) => turnId === "fresh-failure").length,
          1
        );
        child.kill("SIGTERM");
        assert.deepEqual(await exited, [0, null]);
        await t.waitFor(() => {
          assert.equal(connections.size, 0);
        });
      }
    );
  }

  for (const selection of ["*", "watched"]) {
    for (const explicitStatuses of [false, true]) {
      it(
        `monitor hides unloaded activity but preserves a real completion: ${selection}/${explicitStatuses}`,
        { timeout: 10_000 },
        async (t) => {
          let turn: FixtureTurn = {
            completedAt: 0,
            id: "historical",
            status: "failed"
          };
          const startupFixture = await socketFixture(
            t,
            ({ message, reply }) => {
              reply(
                message.method === "thread/read"
                  ? {
                      thread: {
                        name: "Synthetic session",
                        status: { type: "notLoaded" }
                      }
                    }
                  : {
                      data:
                        message.method === "thread/loaded/list"
                          ? ["watched"]
                          : [turn]
                    }
              );
            }
          );
          const { connections, requests } = startupFixture;
          const { child, events, exited } = await monitorAtStartup(
            t,
            startupFixture,
            [
              "--thread",
              selection,
              ...(explicitStatuses
                ? [
                    "--status",
                    "idle",
                    "--status",
                    "failed",
                    "--status",
                    "systemError"
                  ]
                : [])
            ],
            selection === "*" && !explicitStatuses
          );
          await t.waitFor(() => {
            assert.ok(requests.some(({ method }) => method === "thread/read"));
          });
          assert.equal(events.length, 0);
          const [owner] = connections;
          const notify = (type: string) => {
            owner.send(
              JSON.stringify({
                method: "thread/status/changed",
                params: { status: { type }, threadId: "watched" }
              })
            );
          };
          notify("idle");
          await t.waitFor(() => {
            assert.equal(
              requests.filter(({ method }) => method === "thread/turns/list")
                .length,
              2
            );
          });
          assert.equal(events.length, 0);
          notify("notLoaded");
          notify("active");
          turn = {
            id: "completed",
            items: [
              {
                phase: "final_answer",
                text: "Synthetic completed answer",
                type: "agentMessage"
              }
            ],
            status: "completed"
          };
          owner.send(
            JSON.stringify({
              method: "turn/completed",
              params: { threadId: "watched", turn }
            })
          );
          notify("idle");
          await t.waitFor(() => {
            assert.equal(events.length, 2);
          });
          assert.deepEqual(
            events.map(({ event, previous, status, threadName }) => ({
              event,
              previous,
              status,
              threadName
            })),
            [
              {
                event: "turnCompleted",
                previous: "active",
                status: "idle",
                threadName: "Synthetic session"
              },
              {
                event: "threadStatus",
                previous: "active",
                status: "idle",
                threadName: "Synthetic session"
              }
            ]
          );
          assert.equal(events[0].turnId, "completed");
          assert.equal(events[0].finalMessage, "Synthetic completed answer");
          child.kill("SIGTERM");
          assert.deepEqual(await exited, [0, null]);
          await t.waitFor(() => {
            assert.equal(connections.size, 0);
          });
        }
      );
    }
  }

  it(
    "monitor never replays timestamp-qualified historical startup backlogs",
    { timeout: 10_000 },
    async (t) => {
      let injected = false;
      const older = {
        completedAt: 0,
        id: "synthetic-older",
        items: [],
        status: "completed"
      };
      const baseline = {
        completedAt: 0,
        id: "synthetic-baseline",
        items: [],
        status: "completed"
      };
      let latest: FixtureTurn = baseline;
      const startupFixture = await socketFixture(
        t,
        ({ message, reply, connections: targets }) => {
          if (message.method === "thread/loaded/list") {
            reply({ data: ["watched"] });
          } else if (message.method === "thread/turns/list") {
            if (!injected) {
              injected = true;
              const [owner] = targets;
              for (const turn of [older, baseline, older]) {
                owner.send(
                  JSON.stringify({
                    method: "turn/completed",
                    params: { threadId: "watched", turn }
                  })
                );
              }
            }
            reply({ data: [latest] });
          } else {
            reply({ thread: { name: null, status: "idle" } });
          }
        }
      );
      const { connections, requests } = startupFixture;
      const { child, events, exited } = await monitorAtStartup(
        t,
        startupFixture,
        ["--include-unnamed", "--include-initial", "--thread", "*"],
        false
      );
      await t.waitFor(() => {
        assert.ok(requests.some(({ method }) => method === "thread/read"));
      });
      const [owner] = connections;
      owner.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: "active", threadId: "watched" }
        })
      );
      await t.waitFor(() => {
        assert.equal(events.at(-1)?.status, "active");
      });
      assert.equal(events.length, 2);
      assert.ok(events.every(({ event }) => event === "threadStatus"));
      const fresh = {
        completedAt: Math.floor(Date.now() / 1000),
        id: "synthetic-post-launch",
        items: [
          {
            phase: "final_answer",
            text: "Synthetic current final",
            type: "agentMessage"
          }
        ],
        status: "completed"
      };
      for (const turn of [older, baseline, fresh]) {
        owner.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: "watched", turn }
          })
        );
      }
      latest = fresh;
      owner.send(
        JSON.stringify({
          method: "turn/completed",
          params: { threadId: "watched", turn: older }
        })
      );
      owner.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: "idle", threadId: "watched" }
        })
      );
      await t.waitFor(() => {
        assert.deepEqual(
          { event: events.at(-1)?.event, status: events.at(-1)?.status },
          { event: "threadStatus", status: "idle" }
        );
      });
      const terminals = events.filter(
        ({ turnId }) => typeof turnId === "string" && turnId !== ""
      );
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].turnId, fresh.id);
      assert.equal(terminals[0].previous, "active");
      assert.equal(terminals[0].threadName, null);
      assert.equal(terminals[0].finalMessage, "Synthetic current final");
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      await t.waitFor(() => {
        assert.equal(connections.size, 0);
      });
    }
  );

  it("monitor reports socket loss as a transport systemError and exits without reconnecting", async (t) => {
    const { connections, socket } = await socketFixture(t, ({ reply }) => {
      reply({
        thread: {
          name: "Synthetic selection",
          status: { type: "idle" },
          turns: []
        }
      });
    });
    const { events, exited } = monitor(t, socket, [
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 1);
      },
      { timeout: 2000 }
    );
    for (const ws of connections) {
      ws.close();
    }
    assert.deepEqual(await exited, [1, null]);
    assert.equal(events.at(-1)?.event, "transport");
    assert.equal(events.at(-1)?.status, "systemError");
    assert.equal(events.at(-1)?.threadId, null);
  });

  it("monitor validates configuration before connecting and is disabled without watched threads", async (t) => {
    const { requests, socket } = await socketFixture(t, ({ reply }) => {
      reply({});
    });
    await Promise.all(
      [
        ["--thread", "watched", "--status", "invalid"],
        ["--thread", "watched", "--timeout-seconds", "0"],
        ["--thread", "watched", "--timeout-seconds", "1801"],
        ["--thread", "watched", "--timeout-seconds", "invalid"]
      ].map(async (args) => {
        const invalid = monitor(t, socket, args);
        assert.deepEqual(await invalid.exited, [1, null]);
        assert.equal(invalid.events.length, 1);
        assert.equal(invalid.events[0].event, "transport");
        assert.equal(invalid.events[0].status, "systemError");
        assert.equal(invalid.events[0].threadId, null);
      })
    );
    const disabled = monitor(t, socket, []);
    assert.deepEqual(await disabled.exited, [0, null]);
    assert.deepEqual(disabled.events, []);
    assert.equal(requests.length, 0);
  });

  it("blank explicit monitor threads disable an environment selection without connecting", async (t) => {
    const { requests, socket } = await socketFixture(
      t,
      ({ ws }) => {
        ws.terminate();
      },
      { failInitialize: true }
    );
    const { events, exited } = monitor(
      t,
      socket,
      ["--thread", "", "--thread", " "],
      { CODEX_APP_SERVER_MONITOR_THREADS: "watched" }
    );
    const exit = await exited;
    assert.equal(requests.length, 0);
    assert.deepEqual(exit, [0, null]);
    assert.deepEqual(events, []);
  });

  it("explicit notLoaded filtering emits configured snapshots without widening selection", async (t) => {
    const { requests, connections, socket } = await socketFixture(
      t,
      ({ reply }) => {
        reply({
          thread: {
            name: "Synthetic selection",
            status: { type: "notLoaded" },
            turns: []
          }
        });
      }
    );
    const { events, exited } = monitor(
      t,
      socket,
      [
        "--include-initial",
        "--status",
        "notLoaded",
        "--timeout-seconds",
        "0.4"
      ],
      {
        CODEX_APP_SERVER_MONITOR_STATUSES: "idle",
        CODEX_APP_SERVER_MONITOR_THREADS: " first, second, "
      }
    );
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(
      events.map((event) => event.threadId),
      ["first", "second"]
    );
    assert.ok(events.every((event) => event.status === "notLoaded"));
    assert.deepEqual(
      [
        ...new Set(
          requests
            .filter((request) => request.method !== "initialize")
            .map((request) => monitorParams.parse(request.params).threadId)
        )
      ],
      ["first", "second"]
    );
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("explicit monitor arguments override environment selection and filters", async (t) => {
    const { requests, connections, socket } = await socketFixture(
      t,
      ({ reply }) => {
        reply({
          thread: {
            name: "Synthetic selection",
            status: { type: "idle" },
            turns: []
          }
        });
      }
    );
    const { events, exited } = monitor(
      t,
      socket,
      [
        "--include-initial",
        "--thread",
        "",
        "--thread",
        " explicit ",
        "--status",
        "idle",
        "--timeout-seconds",
        "0.4"
      ],
      {
        CODEX_APP_SERVER_MONITOR_STATUSES: "invalid",
        CODEX_APP_SERVER_MONITOR_THREADS: "*"
      }
    );
    assert.deepEqual(await exited, [0, null]);
    assert.equal(events.length, 1);
    assert.equal(events[0].threadId, "explicit");
    assert.equal(events[0].status, "idle");
    assert.ok(
      requests.every(
        (request) =>
          request.method === "initialize" ||
          monitorParams.parse(request.params).threadId === "explicit"
      )
    );
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("configured monitor reports an unavailable socket as a genuine startup failure", async (t) => {
    const { socket, requests } = await socketFixture(t, ({ reply }) => {
      reply({});
    });
    const { events, exited } = monitor(t, `${socket}.absent`, [
      "--thread",
      "watched"
    ]);
    assert.deepEqual(await exited, [1, null]);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "transport");
    assert.equal(events[0].status, "systemError");
    assert.equal(events[0].threadId, null);
    assert.equal(requests.length, 0);
  });

  it("filtered idle monitor remains quiet until its bounded deadline and closes both sockets", async (t) => {
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ reply }) => {
        reply({
          thread: {
            name: "Synthetic selection",
            status: { type: "idle" },
            turns: []
          }
        });
      }
    );
    const { events, exited } = monitor(t, socket, [
      "--include-initial",
      "--thread",
      "watched",
      "--status",
      "failed",
      "--status",
      "systemError",
      "--timeout-seconds",
      "0.4"
    ]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 2);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(await exited, [0, null]);
    assert.equal(events.length, 0);
    assert.ok(requests.some((request) => request.method === "thread/read"));
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor deadline cancels a stalled initialize handshake and closes its socket", async (t) => {
    const { connections, socket } = await socketFixture(t, () => {}, {
      failInitialize: true
    });
    const { events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched",
      "--timeout-seconds",
      "0.1"
    ]);
    assert.deepEqual(await exited, [0, null]);
    assert.equal(events.length, 0);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor isolates failed thread inspections while other selected threads keep emitting", async (t) => {
    const { socket, connections, requests } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (monitorParams.parse(message.params).threadId === "missing") {
          ws.send(
            JSON.stringify({
              error: { code: -32_000, message: "Thread unavailable" },
              id: message.id
            })
          );
        } else if (message.method === "thread/turns/list") {
          reply({ data: [] });
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "missing",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.ok(
      events.some(
        (event) => event.event === "inspection" && event.threadId === "missing"
      )
    );
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type: "active" }, threadId: "watched" }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(events.at(-1)?.status, "active");
      },
      {
        timeout: 2000
      }
    );
    assert.ok(events.every((event) => event.event !== "transport"));
    for (const entry of requests.filter(
      (request) => request.method === "thread/turns/list"
    )) {
      assert.deepEqual(entry.params, {
        itemsView: "notLoaded",
        limit: 1,
        sortDirection: "desc",
        threadId: monitorParams.parse(entry.params).threadId
      });
    }
    assert.ok(
      requests
        .filter((request) => request.method === "thread/read")
        .every(
          (request) =>
            monitorParams.parse(request.params).includeTurns === false
        )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
  });

  it("monitor drops startup notifications after cancellation", async (t) => {
    const { socket, requests, connections } = await socketFixture(
      t,
      ({ message, connections: targets }) => {
        if (message.method === "thread/turns/list") {
          for (const type of ["active", "idle"]) {
            for (const ws of targets) {
              ws.send(
                JSON.stringify({
                  method: "thread/status/changed",
                  params: { status: { type }, threadId: "watched" }
                })
              );
            }
          }
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.ok(
          requests.some((request) => request.method === "thread/turns/list")
        );
      },
      { timeout: 2000 }
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    assert.equal(events.length, 0);
    assert.deepEqual(
      requests.map((request) => request.method),
      ["initialize", "initialize", "thread/turns/list"]
    );
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("wildcard monitor preserves partial snapshots after a loaded-page refusal", async (t) => {
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (
          message.method === "thread/loaded/list" &&
          (monitorParams.parse(message.params).cursor ?? "") !== ""
        ) {
          ws.send(
            JSON.stringify({
              error: { code: -32_000, message: "Page unavailable" },
              id: message.id
            })
          );
        } else if (message.method === "thread/loaded/list") {
          reply({ data: ["watched"], nextCursor: "second" });
        } else if (message.method === "thread/turns/list") {
          reply({ data: [] });
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "*"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.ok(
      events.some(
        (event) => event.event === "inspection" && event.threadId === null
      )
    );
    assert.ok(
      events.some(
        (event) => event.status === "idle" && event.threadId === "watched"
      )
    );
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type: "active" }, threadId: "later" }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(events.at(-1)?.threadId, "later");
      },
      {
        timeout: 2000
      }
    );
    assert.equal(
      requests.filter((request) => request.method === "thread/loaded/list")
        .length,
      2
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
  });

  it("wildcard monitor stops a repeated cursor while retaining discovered threads", async (t) => {
    const { requests, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        if (message.method === "thread/loaded/list") {
          reply({ data: ["watched"], nextCursor: "repeated" });
        } else if (message.method === "thread/turns/list") {
          reply({ data: [] });
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "*"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.match(
      z
        .string()
        .parse(events.find((event) => event.event === "inspection")?.error),
      /repeated its cursor/u
    );
    assert.equal(
      requests.filter((request) => request.method === "thread/loaded/list")
        .length,
      2
    );
    assert.equal(
      requests.filter((request) => request.method === "thread/read").length,
      1
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
  });

  it("wildcard monitor cancellation closes a pending later page without inspecting or reconnecting", async (t) => {
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        if (
          message.method === "thread/loaded/list" &&
          (monitorParams.parse(message.params).cursor ?? "") === ""
        ) {
          reply({ data: ["watched"], nextCursor: "pending" });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "*"
    ]);
    await t.waitFor(
      () => {
        assert.ok(
          requests.some(
            (request) =>
              monitorParams.parse(request.params).cursor === "pending"
          )
        );
      },
      { timeout: 2000 }
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    assert.equal(events.length, 0);
    assert.ok(
      requests.every((request) =>
        ["initialize", "thread/loaded/list"].includes(request.method ?? "")
      )
    );
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  for (const phase of ["initialize", "thread/resume", "thread/read"]) {
    for (const name of ["codex_send", "codex_steer"]) {
      it(`queued ${name} cancellation during ${phase} prevents late delivery and releases its writer`, async (t) => {
        let original: WebSocket | undefined;
        let queued: WebSocket | undefined;
        let lateReply: (() => void) | undefined;
        let paused = true;
        const turns = [{ id: "active", status: "inProgress" }];
        const delivered: string[] = [];
        const { client, connections, requests } = await fixture(
          t,
          ({ message, reply, ws }) => {
            if (message.method === "initialize") {
              original ??= ws;
              if (ws !== original) {
                queued ??= ws;
              }
            }
            const respond = () => {
              if (message.method === "thread/read") {
                reply({ thread: { turns } });
              } else if (message.method === "turn/start") {
                delivered.push(turnInput.parse(message.params).input[0].text);
                const turn = {
                  id: `fresh-${delivered.length}`,
                  status: "completed"
                };
                turns.push(turn);
                ws.send(
                  JSON.stringify({
                    method: "turn/completed",
                    params: { threadId: "watched", turn }
                  })
                );
                reply({ turn });
              } else {
                reply({});
              }
            };
            if (paused && ws === queued && message.method === phase) {
              lateReply = respond;
            } else {
              respond();
            }
          },
          { failInitialize: true }
        );
        const controller = new AbortController();
        const pending = client.callTool(
          {
            arguments: {
              mode: "queue",
              text: "cancelled input",
              thread_id: "watched"
            },
            name
          },
          undefined,
          { signal: controller.signal }
        );
        const rejected = assert.rejects(pending, /Fixture cancellation/u);
        await t.waitFor(
          () => {
            assert.ok(lateReply !== undefined);
          },
          { timeout: 2000 }
        );
        controller.abort(new Error("Fixture cancellation"));
        await rejected;
        await call(client, "codex_queue", { thread_id: "watched" });
        await t.waitFor(
          () => {
            assert.ok(original === undefined || !connections.has(original));
          },
          {
            timeout: 2000
          }
        );
        turns[0].status = "completed";
        paused = false;
        lateReply?.();
        await t.waitFor(
          () => {
            assert.equal(connections.size, 0);
          },
          {
            timeout: 2000
          }
        );
        assert.deepEqual(delivered, []);
        assert.equal(
          requests.filter((request) => request.method === "turn/start").length,
          0
        );
        const receipt = await call(client, "codex_queue", {
          thread_id: "watched"
        });
        assert.ok(
          queueResult
            .parse(receipt.value)
            .messages.every(
              (record) => record.status === "refused" && !("text" in record)
            )
        );
        const fresh = await call(client, "codex_send", {
          text: "fresh accepted input",
          thread_id: "watched"
        });
        assert.equal(fresh.error, false);
        assert.equal(statusResult.parse(fresh.value).status, "started");
        assert.deepEqual(delivered, ["fresh accepted input"]);
        await t.waitFor(
          () => {
            assert.equal(connections.size, 0);
          },
          {
            timeout: 2000
          }
        );
      });
    }
  }

  for (const name of ["codex_send", "codex_steer"]) {
    it(`queued ${name} cancellation preserves acknowledged messages and accepts ordered fresh work`, async (t) => {
      let queueSocket: WebSocket | undefined;
      let initializes = 0;
      let paused = false;
      let lateReply: (() => void) | undefined;
      const turns = [{ id: "active", status: "inProgress" }];
      const delivered: string[] = [];
      const { client, connections, requests } = await fixture(
        t,
        ({ message, reply, ws }) => {
          if (message.method === "initialize") {
            initializes += 1;
            if (initializes === 2) {
              queueSocket = ws;
            }
            reply({});
          } else if (message.method === "thread/read") {
            if (paused && ws === queueSocket) {
              lateReply = () => {
                reply({ thread: { turns } });
              };
            } else {
              reply({ thread: { turns } });
            }
          } else if (message.method === "turn/start") {
            delivered.push(turnInput.parse(message.params).input[0].text);
            const turn = {
              id: `fresh-${delivered.length}`,
              status: "completed"
            };
            turns.push(turn);
            ws.send(
              JSON.stringify({
                method: "turn/completed",
                params: { threadId: "watched", turn }
              })
            );
            reply({ turn });
          } else {
            reply({});
          }
        },
        { failInitialize: true }
      );
      const first = await call(client, "codex_send", {
        text: "acknowledged first",
        thread_id: "watched"
      });
      assert.equal(queueReceipt.parse(first.value).status, "queued");
      paused = true;
      const controller = new AbortController();
      const pending = client.callTool(
        {
          arguments: {
            mode: "queue",
            text: "cancelled input",
            thread_id: "watched"
          },
          name
        },
        undefined,
        { signal: controller.signal }
      );
      const rejected = assert.rejects(pending, /Fixture cancellation/u);
      await t.waitFor(
        () => {
          assert.ok(lateReply !== undefined);
        },
        { timeout: 2000 }
      );
      controller.abort(new Error("Fixture cancellation"));
      await rejected;
      const cancelled = await call(client, "codex_queue", {
        thread_id: "watched"
      });
      const interrupted = await call(client, "codex_interrupt", {
        thread_id: "watched"
      });
      assert.equal(interrupted.error, false);
      assert.equal(statusResult.parse(interrupted.value).status, "interrupted");
      paused = false;
      lateReply?.();
      await t.waitFor(
        () => {
          assert.equal(connections.size, 1);
        },
        {
          timeout: 2000
        }
      );
      assert.equal(
        queueResult.parse(cancelled.value).messages[0].id,
        queueReceipt.parse(first.value).id
      );
      assert.equal(
        queueResult.parse(cancelled.value).messages[0].status,
        "queued"
      );
      assert.ok(
        queueResult
          .parse(cancelled.value)
          .messages.slice(1)
          .every((record) => record.status === "refused" && !("text" in record))
      );
      const fresh = await call(client, "codex_send", {
        text: "fresh accepted input",
        thread_id: "watched"
      });
      assert.equal(fresh.error, false);
      assert.equal(queueReceipt.parse(fresh.value).status, "queued");
      assert.deepEqual(delivered, []);
      turns[0].status = "completed";
      z.instanceof(WebSocket)
        .parse(queueSocket)
        .send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: "watched", turn: turns[0] }
          })
        );
      await t.waitFor(
        () => {
          assert.equal(connections.size, 0);
        },
        {
          timeout: 2000
        }
      );
      assert.deepEqual(delivered, [
        "acknowledged first",
        "fresh accepted input"
      ]);
      assert.equal(
        requests.filter((request) => request.method === "turn/start").length,
        2
      );
      const receipt = await call(client, "codex_queue", {
        thread_id: "watched"
      });
      assert.deepEqual(
        queueResult
          .parse(receipt.value)
          .messages.filter((record) => record.status !== "refused")
          .map((record) => ({ id: record.id, status: record.status })),
        [
          { id: queueReceipt.parse(first.value).id, status: "completed" },
          { id: queueReceipt.parse(fresh.value).id, status: "completed" }
        ]
      );
    });
  }

  it("enqueue cancellation preserves a completion wake for acknowledged messages", async (t) => {
    let queueSocket: WebSocket | undefined;
    let initializes = 0;
    let paused = false;
    let lateReply: (() => void) | undefined;
    const turns = [{ id: "active", status: "inProgress" }];
    const delivered: string[] = [];
    const { client, connections } = await fixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "initialize") {
          initializes += 1;
          if (initializes === 2) {
            queueSocket = ws;
          }
          reply({});
        } else if (message.method === "thread/read") {
          if (paused && ws === queueSocket) {
            lateReply = () => {
              reply({ thread: { turns } });
            };
          } else {
            reply({ thread: { turns } });
          }
        } else if (message.method === "turn/start") {
          delivered.push(turnInput.parse(message.params).input[0].text);
          const turn = { id: "fresh", status: "completed" };
          turns.push(turn);
          ws.send(
            JSON.stringify({
              method: "turn/completed",
              params: { threadId: "watched", turn }
            })
          );
          reply({ turn });
        } else {
          reply({});
        }
      },
      { failInitialize: true }
    );
    const first = await call(client, "codex_send", {
      text: "acknowledged first",
      thread_id: "watched"
    });
    assert.equal(queueReceipt.parse(first.value).status, "queued");
    paused = true;
    const controller = new AbortController();
    const pending = client.callTool(
      {
        arguments: { text: "cancelled input", thread_id: "watched" },
        name: "codex_send"
      },
      undefined,
      { signal: controller.signal }
    );
    const rejected = assert.rejects(pending, /Fixture cancellation/u);
    await t.waitFor(
      () => {
        assert.ok(lateReply !== undefined);
      },
      { timeout: 2000 }
    );
    turns[0].status = "completed";
    z.instanceof(WebSocket)
      .parse(queueSocket)
      .send(
        JSON.stringify({
          method: "turn/completed",
          params: { threadId: "watched", turn: turns[0] }
        })
      );
    const pong = once(z.instanceof(WebSocket).parse(queueSocket), "pong");
    z.instanceof(WebSocket).parse(queueSocket).ping();
    await pong;
    paused = false;
    controller.abort(new Error("Fixture cancellation"));
    await rejected;
    await call(client, "codex_queue", { thread_id: "watched" });
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(delivered, ["acknowledged first"]);
    lateReply?.();
    const receipt = await call(client, "codex_queue", {
      thread_id: "watched"
    });
    assert.deepEqual(
      queueResult
        .parse(receipt.value)
        .messages.map(({ id, status }) => ({ id, status })),
      [{ id: queueReceipt.parse(first.value).id, status: "completed" }]
    );
  });

  for (const name of ["codex_send", "codex_steer"]) {
    it(`queued ${name} cancellation preserves an already-started turn without interruption or retry`, async (t) => {
      let queueSocket: WebSocket | undefined;
      let initializes = 0;
      let lateReply: (() => void) | undefined;
      const turns = [{ id: "original", status: "inProgress" }];
      const delivered: string[] = [];
      const { client, connections, requests } = await fixture(
        t,
        ({ message, reply, ws }) => {
          if (message.method === "initialize") {
            initializes += 1;
            if (initializes === 2) {
              queueSocket = ws;
            }
            reply({});
          } else if (message.method === "thread/read") {
            reply({ thread: { turns } });
          } else if (message.method === "thread/resume") {
            turns[0].status = "completed";
            reply({});
          } else if (message.method === "turn/start") {
            delivered.push(turnInput.parse(message.params).input[0].text);
            const turn = { id: "started", status: "inProgress" };
            turns.push(turn);
            lateReply = () => {
              reply({ turn });
            };
          } else {
            reply({});
          }
        },
        { failInitialize: true }
      );
      const controller = new AbortController();
      const pending = client.callTool(
        {
          arguments: {
            mode: "queue",
            text: "already started input",
            thread_id: "watched"
          },
          name
        },
        undefined,
        { signal: controller.signal }
      );
      const rejected = assert.rejects(pending, /Fixture cancellation/u);
      await t.waitFor(
        () => {
          assert.ok(lateReply !== undefined);
        },
        { timeout: 2000 }
      );
      controller.abort(new Error("Fixture cancellation"));
      await rejected;
      await call(client, "codex_queue", { thread_id: "watched" });
      lateReply?.();
      await t.waitFor(
        async () => {
          const receipt = await call(client, "codex_queue", {
            thread_id: "watched"
          });
          assert.equal(queueResult.parse(receipt.value).messages.length, 1);
          assert.equal(
            queueResult.parse(receipt.value).messages[0].status,
            "started"
          );
          assert.equal(
            queueResult.parse(receipt.value).messages[0].turnId,
            "started"
          );
        },
        { timeout: 2000 }
      );
      assert.ok(queueSocket);
      assert.ok(connections.has(queueSocket));
      assert.deepEqual(delivered, ["already started input"]);
      assert.ok(
        !requests.some((request) => request.method === "turn/interrupt")
      );
      turns[1].status = "completed";
      z.instanceof(WebSocket)
        .parse(queueSocket)
        .send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: "watched", turn: turns[1] }
          })
        );
      await t.waitFor(
        () => {
          assert.equal(connections.size, 0);
        },
        {
          timeout: 2000
        }
      );
      const receipt = await call(client, "codex_queue", {
        thread_id: "watched"
      });
      assert.equal(
        queueResult.parse(receipt.value).messages[0].status,
        "completed"
      );
      assert.deepEqual(delivered, ["already started input"]);
      assert.equal(
        requests.filter((request) => request.method === "turn/start").length,
        1
      );
      assert.ok(
        !requests.some((request) => request.method === "turn/interrupt")
      );
    });
  }

  for (const phase of ["initialize", "thread/read"]) {
    for (const name of ["codex_send", "codex_steer", "codex_interrupt"]) {
      it(`curated ${name} cancellation during ${phase} prevents writes and releases its writer`, async (t) => {
        let paused = true;
        let lateReply: (() => void) | undefined;
        const { client, connections, requests } = await fixture(
          t,
          ({ message, reply }) => {
            const result =
              message.method === "thread/read"
                ? {
                    thread: {
                      status: { type: "active" },
                      turns: [{ id: "active", status: "inProgress" }]
                    }
                  }
                : {};
            if (paused && message.method === phase) {
              lateReply = () => {
                reply(result);
              };
            } else {
              reply(result);
            }
          },
          { failInitialize: phase === "initialize" }
        );
        const controller = new AbortController();
        const pending = client.callTool(
          {
            arguments: {
              mode: "steer",
              text: "Fixture cancelled input",
              thread_id: "watched"
            },
            name
          },
          undefined,
          { signal: controller.signal }
        );
        const rejected = assert.rejects(pending, /Fixture cancellation/u);
        await t.waitFor(
          () => {
            assert.ok(lateReply !== undefined);
          },
          { timeout: 2000 }
        );
        controller.abort(new Error("Fixture cancellation"));
        await rejected;
        await t.waitFor(
          () => {
            assert.equal(connections.size, 0);
          },
          {
            timeout: 2000
          }
        );
        lateReply?.();
        assert.ok(
          requests.every((request) =>
            ["initialize", "thread/read"].includes(request.method ?? "")
          )
        );
        const receipt = await call(client, "codex_queue", {
          thread_id: "watched"
        });
        assert.deepEqual(queueResult.parse(receipt.value).messages, []);
        paused = false;
        const fresh = await call(client, "codex_interrupt", {
          thread_id: "watched"
        });
        assert.equal(fresh.error, false);
        assert.equal(statusResult.parse(fresh.value).status, "interrupted");
      });
    }
  }

  it("monitor deduplicates newer idle inspection failures against buffered older completions", async (t) => {
    const error = {
      code: "model_not_found",
      message: "Fixture model is absent"
    };
    let inspections = 0;
    const { connections, socket } = await socketFixture(
      t,
      ({ message, reply, connections: targets }) => {
        if (message.method === "thread/loaded/list") {
          reply({ data: ["watched"] });
        } else if (message.method === "thread/turns/list") {
          inspections += 1;
          if (inspections === 2) {
            const [owner] = targets;
            for (const id of ["failure-a", "failure-b"]) {
              owner.send(
                JSON.stringify({
                  method: "turn/completed",
                  params: {
                    threadId: "watched",
                    turn: { error, id, status: "failed" }
                  }
                })
              );
            }
            owner.send(
              JSON.stringify({
                method: "thread/status/changed",
                params: { status: { type: "active" }, threadId: "sentinel" }
              })
            );
            reply({ data: [{ error, id: "failure-b", status: "failed" }] });
          } else {
            reply({ data: [] });
          }
        } else {
          reply({ thread: { status: { type: "active" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "*"
    ]);
    await t.waitFor(() => {
      assert.equal(events[0]?.status, "active");
    });
    const [owner] = connections;
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "watched",
          turn: { error, id: "failure-a", status: "failed" }
        }
      })
    );
    await t.waitFor(() => {
      assert.equal(
        events.filter((event) => event.event === "turnError").length,
        1
      );
    });
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: { type: "idle" }, threadId: "watched" }
      })
    );
    await t.waitFor(() => {
      assert.equal(events.at(-1)?.threadId, "sentinel");
    });
    assert.deepEqual(
      events
        .filter((event) => event.event === "turnError")
        .map((event) => event.turnId),
      ["failure-a", "failure-b"]
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  it("monitor falls back to thread/read turns when paginated turns are unsupported", async (t) => {
    let status = "active";
    let turn: FixtureTurn = { id: "initial", status: "inProgress" };
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/turns/list") {
          ws.send(
            JSON.stringify({
              error: {
                code: -32_601,
                message: "paginated_threads is not supported yet"
              },
              id: message.id
            })
          );
        } else {
          reply({
            thread: {
              status: { type: status },
              ...(monitorParams.parse(message.params).includeTurns === true
                ? { turns: [turn] }
                : {})
            }
          });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events[0]?.status, "active");
      },
      {
        timeout: 2000
      }
    );
    assert.ok(
      requests.some(
        (request) =>
          request.method === "thread/read" &&
          monitorParams.parse(request.params).includeTurns === true
      )
    );
    assert.equal(
      requests.filter((request) => request.method === "thread/turns/list")
        .length,
      1
    );
    assert.ok(events.every((event) => event.event === "threadStatus"));
    const notify = (type: string) => {
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type }, threadId: "watched" }
          })
        );
      }
    };
    status = "idle";
    turn = {
      error: { message: "fixture failure" },
      id: "initial",
      status: "failed"
    };
    notify("idle");
    await t.waitFor(
      () => {
        assert.equal(events.length, 3);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      events.map((event) => [event.event, event.status]),
      [
        ["threadStatus", "active"],
        ["turnError", "failed"],
        ["threadStatus", "idle"]
      ]
    );
    assert.equal(events[1].turnId, "initial");
    assert.equal(
      z.looseObject({ message: z.string() }).parse(events[1].error).message,
      "fixture failure"
    );
    notify("idle");
    await t.waitFor(() => {
      assert.equal(
        requests.filter(
          ({ method, params }) =>
            method === "thread/read" &&
            monitorParams.parse(params).includeTurns === true
        ).length,
        3
      );
    });
    assert.equal(events.length, 3);
    assert.equal(
      requests.filter((request) => request.method === "thread/turns/list")
        .length,
      1
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor emits one capability notice when no supported turn read exists", async (t) => {
    const { connections, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        const turnRead =
          message.method === "thread/turns/list" ||
          (message.method === "thread/read" &&
            monitorParams.parse(message.params).includeTurns === true);
        if (turnRead) {
          ws.send(
            JSON.stringify({
              error: { code: -32_601, message: "not supported yet" },
              id: message.id
            })
          );
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched",
      "--status",
      "idle",
      "--status",
      "failed"
    ]);
    await t.waitFor(
      () => {
        assert.equal(
          events.filter((event) => event.event === "capability").length,
          1
        );
      },
      { timeout: 2000 }
    );
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type: "idle" }, threadId: "watched" }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.equal(events[0].event, "threadStatus");
    assert.equal(events[0].status, "idle");
    assert.equal(events[0].previous, null);
    assert.equal(events[1].event, "capability");
    assert.equal(events[1].status, "systemError");
    assert.equal(events[1].threadId, null);
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type: "idle" }, threadId: "watched" }
        })
      );
    }
    const [owner] = connections;
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "watched",
          turn: {
            error: { message: "fixture failure" },
            id: "later",
            status: "failed"
          }
        }
      })
    );
    await t.waitFor(
      () => {
        assert.equal(events.length, 3);
      },
      { timeout: 2000 }
    );
    assert.equal(events.at(-1)?.event, "turnError");
    assert.equal(events.at(-1)?.turnId, "later");
    assert.ok(events.every((event) => event.event !== "inspection"));
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor reports a status-read failure refused after unsupported turn reads", async (t) => {
    const { connections, socket } = await socketFixture(
      t,
      ({ message, ws }) => {
        if (message.method === "thread/turns/list") {
          ws.send(
            JSON.stringify({
              error: {
                code: -32_601,
                message: "paginated_threads is not supported yet"
              },
              id: message.id
            })
          );
        } else if (
          message.method === "thread/read" &&
          monitorParams.parse(message.params).includeTurns === true
        ) {
          ws.send(
            JSON.stringify({
              error: { code: -32_601, message: "not supported yet" },
              id: message.id
            })
          );
        } else {
          ws.send(
            JSON.stringify({
              error: { code: -32_000, message: "Thread unavailable" },
              id: message.id
            })
          );
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.equal(events[0].event, "inspection");
    assert.equal(events[0].status, "systemError");
    assert.equal(events[0].threadId, "watched");
    assert.match(z.string().parse(events[0].error), /Thread unavailable/u);
    assert.equal(events[1].event, "capability");
    assert.equal(events[1].status, "systemError");
    assert.equal(events[1].threadId, null);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor retries an empty-rollout thread on its next status change", async (t) => {
    let empty = true;
    let turn: FixtureTurn = { id: "initial", status: "inProgress" };
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/turns/list") {
          if (empty) {
            ws.send(
              JSON.stringify({
                error: {
                  code: -32_603,
                  message: "failed to read thread: ... rollout ... is empty"
                },
                id: message.id
              })
            );
          } else {
            reply({ data: [turn] });
          }
        } else {
          reply({ thread: { status: { type: "active" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.ok(
          requests.some((request) => request.method === "thread/turns/list")
        );
      },
      { timeout: 2000 }
    );
    await t.waitFor(
      () => {
        assert.equal(events.length, 1);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(events[0], {
      event: "threadStatus",
      previous: null,
      status: "active",
      threadId: "watched",
      threadName: null
    });
    const notify = () => {
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type: "active" }, threadId: "watched" }
          })
        );
      }
    };
    notify();
    await t.waitFor(() => {
      assert.equal(
        requests.filter(({ method }) => method === "thread/turns/list").length,
        2
      );
    });
    assert.equal(events.length, 1);
    empty = false;
    turn = {
      error: { message: "fixture failure" },
      id: "initial",
      status: "failed"
    };
    notify();
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.equal(events[1].event, "turnError");
    assert.equal(events[1].turnId, "initial");
    assert.ok(events.every((event) => event.event !== "inspection"));
    assert.ok(events.every((event) => event.event !== "capability"));
    assert.equal(
      requests.filter(
        (request) =>
          request.method === "thread/read" &&
          monitorParams.parse(request.params).includeTurns === false
      ).length,
      2
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor falls back per thread while other threads keep paginated turns", async (t) => {
    const error = { message: "fixture failure" };
    const turns = new Map([
      ["legacy", [{ error, id: "legacy-failure", status: "failed" }]],
      ["paginated", [{ error, id: "paginated-failure", status: "failed" }]]
    ]);
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/turns/list") {
          if (monitorParams.parse(message.params).threadId === "legacy") {
            ws.send(
              JSON.stringify({
                error: {
                  code: -32_601,
                  message: "paginated_threads is not supported yet"
                },
                id: message.id
              })
            );
          } else {
            reply({ data: turns.get("paginated") });
          }
        } else {
          reply({
            thread: {
              status: { type: "idle" },
              ...(monitorParams.parse(message.params).includeTurns === true
                ? { turns: turns.get("legacy") }
                : {})
            }
          });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "legacy",
      "--thread",
      "paginated"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(
      events
        .filter((event) => event.event === "threadStatus")
        .map((event) => [event.threadId, event.status, event.previous]),
      [
        ["legacy", "idle", null],
        ["paginated", "idle", null]
      ]
    );
    assert.deepEqual(
      events
        .filter((event) => event.event === "turnError")
        .map((event) => event.turnId),
      []
    );
    assert.ok(events.every((event) => event.event !== "inspection"));
    assert.ok(events.every((event) => event.event !== "capability"));
    assert.ok(
      requests
        .filter(
          (request) =>
            request.method === "thread/read" &&
            monitorParams.parse(request.params).includeTurns === true
        )
        .every(
          (request) => monitorParams.parse(request.params).threadId === "legacy"
        )
    );
    assert.equal(
      requests.filter(
        (request) =>
          request.method === "thread/turns/list" &&
          monitorParams.parse(request.params).threadId === "paginated"
      ).length,
      1
    );
    const [owner] = connections;
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: { type: "idle" }, threadId: "paginated" }
      })
    );
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: { type: "idle" }, threadId: "legacy" }
      })
    );
    await t.waitFor(() => {
      assert.equal(
        requests.filter(
          (request) =>
            request.method === "thread/turns/list" &&
            monitorParams.parse(request.params).threadId === "paginated"
        ).length,
        2
      );
    });
    assert.equal(events.length, 2);
    assert.equal(
      requests.filter(
        (request) =>
          request.method === "thread/turns/list" &&
          monitorParams.parse(request.params).threadId === "legacy"
      ).length,
      1
    );
    assert.ok(
      requests
        .filter(
          (request) =>
            request.method === "thread/read" &&
            monitorParams.parse(request.params).includeTurns === true
        )
        .every(
          (request) => monitorParams.parse(request.params).threadId === "legacy"
        )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor retries a not-materialized thread on its next status change", async (t) => {
    let materialized = false;
    const turn = {
      error: { message: "fixture failure" },
      id: "first",
      status: "failed"
    };
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/turns/list") {
          if (materialized) {
            reply({ data: [turn] });
          } else {
            ws.send(
              JSON.stringify({
                error: {
                  code: -32_600,
                  message:
                    "thread watched is not materialized yet; thread/turns/list is unavailable before first user message"
                },
                id: message.id
              })
            );
          }
        } else {
          reply({ thread: { status: { type: "active" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events.length, 1);
      },
      { timeout: 2000 }
    );
    assert.deepEqual(events[0], {
      event: "threadStatus",
      previous: null,
      status: "active",
      threadId: "watched",
      threadName: null
    });
    assert.equal(
      requests.filter(
        (request) =>
          request.method === "thread/read" &&
          monitorParams.parse(request.params).includeTurns === false
      ).length,
      1
    );
    materialized = true;
    for (const ws of connections) {
      ws.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type: "idle" }, threadId: "watched" }
        })
      );
    }
    await t.waitFor(
      () => {
        assert.equal(events.length, 3);
      },
      { timeout: 2000 }
    );
    assert.equal(events[1].event, "turnError");
    assert.equal(events[1].turnId, "first");
    assert.equal(events[2].status, "idle");
    assert.ok(events.every((event) => event.event !== "inspection"));
    assert.equal(
      requests.filter(
        (request) =>
          request.method === "thread/read" &&
          monitorParams.parse(request.params).includeTurns === false
      ).length,
      3
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor keeps startup snapshots after a refused turn read and no redundant retry reads", async (t) => {
    let empty = true;
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/turns/list") {
          if (empty) {
            ws.send(
              JSON.stringify({
                error: {
                  code: -32_603,
                  message: "failed to read thread: ... rollout ... is empty"
                },
                id: message.id
              })
            );
          } else {
            reply({
              data: [
                {
                  error: { message: "fixture failure" },
                  id: "initial",
                  status: "failed"
                }
              ]
            });
          }
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched"
    ]);
    await t.waitFor(
      () => {
        assert.ok(
          events.some(
            (event) =>
              event.event === "threadStatus" &&
              event.previous === null &&
              event.status === "idle"
          )
        );
      },
      { timeout: 2000 }
    );
    const statusReads = () =>
      requests.filter(
        (request) =>
          request.method === "thread/read" &&
          monitorParams.parse(request.params).includeTurns === false
      ).length;
    assert.equal(statusReads(), 1);
    const notify = (type: string) => {
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type }, threadId: "watched" }
          })
        );
      }
    };
    notify("active");
    await t.waitFor(() => {
      assert.ok(
        events.some(
          (event) => event.event === "threadStatus" && event.status === "active"
        )
      );
    });
    assert.equal(statusReads(), 2);
    assert.deepEqual(
      events.filter((event) => event.event === "threadStatus"),
      [
        {
          event: "threadStatus",
          previous: null,
          status: "idle",
          threadId: "watched",
          threadName: null
        },
        {
          event: "threadStatus",
          previous: "idle",
          status: "active",
          threadId: "watched",
          threadName: null
        }
      ]
    );
    empty = false;
    notify("notLoaded");
    const [owner] = connections;
    const received = once(owner, "pong", { signal: AbortSignal.timeout(2000) });
    owner.ping();
    await received;
    assert.ok(
      !events.some((event) => event.event === "turnError"),
      "notLoaded must clear the deferred retry"
    );
    assert.equal(
      events.filter((event) => event.event === "threadStatus").length,
      2
    );
    notify("idle");
    await t.waitFor(
      () => {
        assert.ok(
          events.some(
            (event) => event.event === "turnError" && event.turnId === "initial"
          )
        );
      },
      { timeout: 2000 }
    );
    assert.equal(statusReads(), 3);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor bounds deferred threads and drops the oldest entry past the cap", async (t) => {
    const refusing = new Set(["oldest"]);
    const turnRequests: (string | undefined)[] = [];
    const { connections, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/loaded/list") {
          reply({ data: ["oldest"] });
        } else if (message.method === "thread/turns/list") {
          turnRequests.push(monitorParams.parse(message.params).threadId);
          if (
            refusing.has(monitorParams.parse(message.params).threadId ?? "")
          ) {
            ws.send(
              JSON.stringify({
                error: {
                  code: -32_603,
                  message: "failed to read thread: ... rollout ... is empty"
                },
                id: message.id
              })
            );
          } else {
            reply({ data: [] });
          }
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "*"
    ]);
    await t.waitFor(
      () => {
        assert.ok(turnRequests.includes("oldest"));
      },
      {
        timeout: 2000
      }
    );
    const notify = (threadId: string, type: string) => {
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type }, threadId }
          })
        );
      }
    };
    for (let count = 0; count < 128; count += 1) {
      refusing.add(`bulk-${count}`);
      notify(`bulk-${count}`, "idle");
    }
    await t.waitFor(
      () => {
        assert.ok(turnRequests.includes("bulk-127"));
      },
      {
        timeout: 2000
      }
    );
    notify("oldest", "active");
    notify("bulk-0", "active");
    await t.waitFor(
      () => {
        assert.equal(turnRequests.filter((id) => id === "bulk-0").length, 2);
      },
      { timeout: 2000 }
    );
    assert.equal(turnRequests.filter((id) => id === "oldest").length, 1);
    notify("oldest", "idle");
    await t.waitFor(
      () => {
        assert.equal(turnRequests.filter((id) => id === "oldest").length, 2);
      },
      { timeout: 2000 }
    );
    assert.ok(events.every((event) => event.event !== "inspection"));
    assert.ok(events.every((event) => event.event !== "capability"));
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("monitor drops a deferred thread when it leaves daemon memory", async (t) => {
    let refused = true;
    const turnRequests: (string | undefined)[] = [];
    const { connections, socket } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/turns/list") {
          turnRequests.push(monitorParams.parse(message.params).threadId);
          if (refused) {
            ws.send(
              JSON.stringify({
                error: {
                  code: -32_603,
                  message: "failed to read thread: ... rollout ... is empty"
                },
                id: message.id
              })
            );
          } else {
            reply({ data: [] });
          }
        } else {
          reply({ thread: { status: { type: "idle" } } });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, [
      "--include-unnamed",
      "--include-initial",
      "--thread",
      "watched",
      "--status",
      "idle",
      "--status",
      "active",
      "--status",
      "notLoaded"
    ]);
    await t.waitFor(
      () => {
        assert.equal(events[0]?.status, "idle");
      },
      {
        timeout: 2000
      }
    );
    assert.equal(turnRequests.length, 1);
    const notify = (type: string) => {
      for (const ws of connections) {
        ws.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type }, threadId: "watched" }
          })
        );
      }
    };
    notify("notLoaded");
    await t.waitFor(
      () => {
        assert.equal(events.length, 2);
      },
      { timeout: 2000 }
    );
    assert.equal(events[1].status, "notLoaded");
    refused = false;
    notify("active");
    notify("idle");
    await t.waitFor(
      () => {
        assert.equal(turnRequests.length, 2);
      },
      {
        timeout: 2000
      }
    );
    await t.waitFor(
      () => {
        assert.equal(events.length, 3);
      },
      { timeout: 2000 }
    );
    assert.equal(turnRequests.length, 2);
    assert.equal(events[2].previous, "active");
    assert.equal(events[2].status, "idle");
    assert.ok(events.every((event) => event.event !== "inspection"));
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(
      () => {
        assert.equal(connections.size, 0);
      },
      { timeout: 2000 }
    );
  });

  it("default wildcard monitor silently baselines history and emits named post-launch transitions and terminals", async (t) => {
    let name = "Synthetic initial name";
    let turn: FixtureTurn = {
      id: "old-failure",
      itemsView: "notLoaded",
      status: "failed"
    };
    const final = "Synthetic final answer 한글\n".repeat(10_000);
    const { connections, requests, socket } = await socketFixture(
      t,
      ({ message, reply }) => {
        if (message.method === "thread/loaded/list") {
          reply(
            (monitorParams.parse(message.params).cursor ?? "") === ""
              ? { data: ["watched"], nextCursor: "next" }
              : { data: ["second"] }
          );
        } else if (message.method === "thread/read") {
          reply({ thread: { name, status: "idle" } });
        } else if (message.method === "thread/items/list") {
          reply(
            (monitorParams.parse(message.params).cursor ?? "") === ""
              ? {
                  data: [
                    {
                      item: {
                        phase: "commentary",
                        text: "Synthetic progress",
                        type: "agentMessage"
                      },
                      turnId: monitorParams.parse(message.params).turnId
                    }
                  ],
                  nextCursor: "last"
                }
              : {
                  data: [
                    {
                      item: {
                        phase: "final_answer",
                        text: final,
                        type: "agentMessage"
                      },
                      turnId: monitorParams.parse(message.params).turnId
                    },
                    {
                      item: {
                        phase: "final_answer",
                        text: "Synthetic unrelated turn",
                        type: "agentMessage"
                      },
                      turnId: "unrelated"
                    }
                  ]
                }
          );
        } else {
          reply({ data: [turn] });
        }
      }
    );
    const { child, events, exited } = monitor(t, socket, ["--thread", "*"]);
    await t.waitFor(() => {
      assert.equal(
        requests.filter(({ method }) => method === "thread/read").length,
        2
      );
    });
    assert.equal(events.length, 0);
    const [owner] = connections;
    const status = (threadId: string, type: string) => {
      owner.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: { type }, threadId }
        })
      );
    };
    status("watched", "idle");
    status("watched", "active");
    await t.waitFor(() => {
      assert.equal(events.length, 1);
    });
    assert.equal(events[0].previous, "idle");
    assert.equal(events[0].threadName, name);
    name = "Synthetic renamed thread";
    turn = {
      id: "fresh-completion",
      itemsView: "notLoaded",
      status: "completed"
    };
    status("watched", "idle");
    await t.waitFor(() => {
      assert.equal(events.length, 3);
    });
    assert.equal(events[1].event, "turnCompleted");
    assert.equal(events[1].turnId, "fresh-completion");
    assert.equal(events[1].turnStatus, "completed");
    assert.equal(events[1].finalMessage, final);
    assert.equal(events[1].threadName, name);
    status("watched", "idle");
    turn = { id: "old-failure", itemsView: "notLoaded", status: "failed" };
    status("watched", "idle");
    status("new-thread", "active");
    await t.waitFor(() => {
      assert.equal(
        requests.filter(
          ({ method, params }) =>
            method === "thread/turns/list" &&
            monitorParams.parse(params).threadId === "watched"
        ).length,
        5
      );
    });
    assert.equal(events.length, 3);
    turn = { id: "fresh-failure", items: [], status: "failed" };
    status("new-thread", "idle");
    await t.waitFor(() => {
      assert.equal(events.length, 5);
    });
    assert.equal(events[3].event, "turnError");
    assert.equal(events[3].previous, "active");
    assert.equal(events[3].finalMessage, null);
    assert.equal(events[4].threadId, "new-thread");
    assert.ok(!events.some(({ turnId }) => turnId === "old-failure"));
    assert.ok(
      requests
        .filter(({ method }) => method === "thread/items/list")
        .every(
          ({ params }) =>
            monitorParams.parse(params).turnId === "fresh-completion"
        )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  for (const [
    includeUnnamed,
    includeInitial,
    includeNotLoaded,
    includePreviousNotLoaded
  ] of [
    [false, false, false, false],
    [true, false, false, false],
    [false, true, false, false],
    [false, false, true, false],
    [false, false, false, true],
    [true, true, true, true]
  ]) {
    it(`wildcard monitor selects name, previous, and current categories independently: ${includeUnnamed}/${includeInitial}/${includeNotLoaded}/${includePreviousNotLoaded}`, async (t) => {
      const { connections, requests, socket } = await socketFixture(
        t,
        ({ message, reply }) => {
          reply(
            message.method === "thread/read"
              ? {
                  thread: {
                    name:
                      monitorParams.parse(message.params).threadId ===
                      "sentinel"
                        ? "Synthetic sentinel"
                        : null
                  }
                }
              : { data: [] }
          );
        }
      );
      const args = [
        ...(includeUnnamed ? ["--include-unnamed"] : []),
        ...(includeInitial ? ["--include-initial"] : []),
        ...(includePreviousNotLoaded ? ["--include-previous-not-loaded"] : []),
        ...(includeNotLoaded
          ? ["--status", "active", "--status", "idle", "--status", "notLoaded"]
          : []),
        "--thread",
        "*"
      ];
      const { child, events, exited } = monitor(t, socket, args);
      await t.waitFor(() => {
        assert.ok(
          requests.some(({ method }) => method === "thread/loaded/list")
        );
      });
      const [owner] = connections;
      for (const type of [
        "active",
        "notLoaded",
        "idle",
        "notLoaded",
        "active",
        "idle",
        "idle"
      ]) {
        owner.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: { type }, threadId: "new-thread" }
          })
        );
      }
      for (const type of ["active", "idle"]) {
        owner.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: type, threadId: "sentinel" }
          })
        );
      }
      const expected = includeUnnamed
        ? [
            ...(includeInitial ? [{ previous: null, status: "active" }] : []),
            ...(includeNotLoaded
              ? [{ previous: "active", status: "notLoaded" }]
              : []),
            ...(includePreviousNotLoaded
              ? [{ previous: "notLoaded", status: "idle" }]
              : []),
            ...(includeNotLoaded
              ? [{ previous: "idle", status: "notLoaded" }]
              : []),
            ...(includePreviousNotLoaded
              ? [{ previous: "notLoaded", status: "active" }]
              : []),
            { previous: "active", status: "idle" }
          ]
        : [];
      await t.waitFor(() => {
        assert.equal(
          events.filter(({ threadId }) => threadId === "sentinel").length,
          includeInitial ? 2 : 1
        );
      });
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(
        events
          .filter(({ threadId }) => threadId !== "sentinel")
          .map(({ previous, status }) => ({ previous, status })),
        expected
      );
      assert.ok(
        events
          .filter(({ threadId }) => threadId !== "sentinel")
          .every(({ threadName }) => threadName === null)
      );
      await t.waitFor(() => {
        assert.equal(connections.size, 0);
      });
    });
  }

  it("monitor preserves concurrent fresh failures through inspector initialization and later baselines", async (t) => {
    let initializes = 0;
    const fresh = {
      id: "racing-failure",
      items: [
        {
          phase: "commentary",
          text: "Synthetic progress",
          type: "agentMessage"
        }
      ],
      status: "failed"
    };
    const startupFixture = await socketFixture(
      t,
      ({ message, reply, connections: targets }) => {
        if (message.method === "initialize") {
          initializes += 1;
          if (initializes === 2) {
            const [owner] = targets;
            owner.send(
              JSON.stringify({
                method: "thread/status/changed",
                params: { status: "active", threadId: "watched" }
              })
            );
            owner.send(
              JSON.stringify({
                method: "turn/completed",
                params: { threadId: "watched", turn: fresh }
              })
            );
            owner.once("pong", () => {
              reply({});
            });
            owner.ping();
          } else {
            reply({});
          }
        } else if (message.method === "thread/turns/list") {
          reply({ data: [fresh] });
        } else {
          reply({ thread: { name: "Synthetic race", status: "active" } });
        }
      },
      { failInitialize: true }
    );
    const { connections } = startupFixture;
    const { child, events, exited } = await monitorAtStartup(
      t,
      startupFixture,
      ["--include-initial", "--thread", "watched"],
      false
    );
    await t.waitFor(() => {
      assert.equal(events.length, 2);
    });
    assert.equal(events.at(-1)?.event, "turnError");
    assert.equal(events.at(-1)?.turnId, fresh.id);
    assert.equal(events.at(-1)?.previous, "active");
    assert.equal(events.at(-1)?.threadName, "Synthetic race");
    assert.equal(events.at(-1)?.finalMessage, null);
    const [owner] = connections;
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: { threadId: "watched", turn: fresh }
      })
    );
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: "idle", threadId: "watched" }
      })
    );
    await t.waitFor(() => {
      assert.equal(events.at(-1)?.status, "idle");
    });
    assert.equal(events.filter(({ event }) => event === "turnError").length, 1);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  it("monitor preserves a terminal notification received during its first initialization", async (t) => {
    let initializes = 0;
    const historical = {
      completedAt: 0,
      id: "historical-initialization-terminal",
      status: "completed"
    };
    const turn = {
      id: "initialization-terminal",
      items: [
        {
          phase: "final_answer",
          text: "Fresh completion",
          type: "agentMessage"
        }
      ],
      status: "completed"
    };
    const startupFixture = await socketFixture(
      t,
      ({ message, reply, connections: targets }) => {
        if (message.method === "initialize") {
          initializes += 1;
          if (initializes === 1) {
            const [owner] = targets;
            owner.send(
              JSON.stringify({
                method: "thread/status/changed",
                params: { status: "active", threadId: "watched" }
              })
            );
            owner.send(
              JSON.stringify({
                method: "turn/completed",
                params: { threadId: "watched", turn: historical }
              })
            );
            owner.send(
              JSON.stringify({
                method: "turn/completed",
                params: { threadId: "watched", turn }
              })
            );
          }
          reply({});
        } else if (message.method === "thread/turns/list") {
          reply({ data: [turn] });
        } else {
          reply({
            thread: { name: "Synthetic startup name", status: "active" }
          });
        }
      },
      { failInitialize: true }
    );
    const { connections } = startupFixture;
    const { child, events, exited } = await monitorAtStartup(
      t,
      startupFixture,
      ["--include-unnamed", "--thread", "watched"],
      false
    );
    await t.waitFor(
      () => {
        assert.equal(
          events.filter(({ turnId }) => turnId === turn.id).length,
          1
        );
      },
      { timeout: 2000 }
    );
    const terminal = events.find(({ turnId }) => turnId === turn.id);
    assert.ok(terminal);
    assert.equal(terminal.event, "turnCompleted");
    assert.equal(terminal.previous, "active");
    assert.equal(terminal.finalMessage, "Fresh completion");
    assert.equal(
      events.filter(({ turnId }) => turnId === historical.id).length,
      0
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  for (const outcome of ["failed", "completed"]) {
    for (const race of [
      "active-idle",
      "idle-only",
      "idle-read",
      "historical"
    ]) {
      it(`monitor correlates status-only startup terminals with native baselines: ${outcome}/${race}`, async (t) => {
        let initializes = 0;
        let injected = false;
        const fresh = {
          ...(race === "historical" ? { completedAt: 0 } : {}),
          id: "synthetic-startup-turn",
          items:
            outcome === "completed"
              ? [
                  {
                    phase: "final_answer",
                    text: "Synthetic startup final",
                    type: "agentMessage"
                  }
                ]
              : [],
          status: outcome
        };
        const startupFixture = await socketFixture(
          t,
          ({ message, reply, connections: targets }) => {
            if (message.method === "initialize") {
              initializes += 1;
              if (initializes === 2 && race !== "idle-read") {
                const [owner] = targets;
                for (const status of race === "idle-only"
                  ? ["idle"]
                  : ["active", "idle"]) {
                  owner.send(
                    JSON.stringify({
                      method: "thread/status/changed",
                      params: { status, threadId: "watched" }
                    })
                  );
                }
                owner.once("pong", () => {
                  reply({});
                });
                owner.ping();
              } else {
                reply({});
              }
            } else if (message.method === "thread/loaded/list") {
              reply({ data: ["watched"] });
            } else if (message.method === "thread/turns/list") {
              reply({ data: [fresh] });
            } else {
              const result = {
                thread: {
                  name: "Synthetic startup name",
                  status: ["idle-only", "idle-read"].includes(race)
                    ? "active"
                    : "idle"
                }
              };
              if (
                race === "idle-read" &&
                !injected &&
                monitorParams.parse(message.params).includeTurns !== true
              ) {
                injected = true;
                const [owner] = targets;
                owner.send(
                  JSON.stringify({
                    method: "thread/status/changed",
                    params: { status: "idle", threadId: "watched" }
                  })
                );
                owner.once("pong", () => {
                  reply(result);
                });
                owner.ping();
              } else {
                reply(result);
              }
            }
          },
          { failInitialize: true }
        );
        const { connections } = startupFixture;
        const { child, events, exited } = await monitorAtStartup(
          t,
          startupFixture,
          ["--include-initial", "--thread", "*"],
          false
        );
        await t.waitFor(() => {
          assert.ok(
            events.some(
              ({ event, status, previous }) =>
                event === "threadStatus" &&
                status === "idle" &&
                previous === "active"
            )
          );
        });
        const terminals = events.filter(({ turnId }) => turnId === fresh.id);
        assert.equal(terminals.length, race === "historical" ? 0 : 1);
        if (race !== "historical") {
          assert.equal(
            terminals[0].event,
            outcome === "failed" ? "turnError" : "turnCompleted"
          );
          assert.equal(terminals[0].previous, "active");
          assert.equal(terminals[0].threadName, "Synthetic startup name");
          assert.equal(
            terminals[0].finalMessage,
            outcome === "completed" ? "Synthetic startup final" : null
          );
        }
        assert.equal(
          events.filter(({ previous }) => previous === null).length,
          1
        );
        const [owner] = connections;
        owner.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: "watched", turn: fresh }
          })
        );
        owner.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { status: "idle", threadId: "watched" }
          })
        );
        const next = {
          ...fresh,
          completedAt: undefined,
          id: "synthetic-distinct-turn"
        };
        owner.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: "watched", turn: next }
          })
        );
        await t.waitFor(() => {
          assert.equal(events.at(-1)?.turnId, next.id);
        });
        assert.equal(
          events.filter(({ turnId }) => turnId === fresh.id).length,
          race === "historical" ? 0 : 1
        );
        child.kill("SIGTERM");
        assert.deepEqual(await exited, [0, null]);
        await t.waitFor(() => {
          assert.equal(connections.size, 0);
        });
      });
    }
  }

  it("terminal enrichment correlates exact turns and diagnoses missing history without substituting progress or stale finals", async (t) => {
    let missing = false;
    const { connections, requests, socket, wsServer } = await socketFixture(
      t,
      ({ message, reply, ws }) => {
        if (message.method === "thread/items/list") {
          ws.send(
            JSON.stringify({
              error: {
                code: -32_601,
                message: "Synthetic unsupported items"
              },
              id: message.id
            })
          );
        } else if (message.method === "thread/turns/list") {
          reply({ data: [] });
        } else {
          reply({
            thread: {
              name: null,
              status: "active",
              turns: [
                {
                  id: "stale",
                  items: [
                    {
                      phase: "final_answer",
                      text: "Synthetic stale final",
                      type: "agentMessage"
                    }
                  ],
                  status: "completed"
                },
                ...(missing
                  ? []
                  : [
                      {
                        id: "correlated",
                        items: [
                          {
                            phase: "commentary",
                            text: "Synthetic progress",
                            type: "agentMessage"
                          },
                          {
                            phase: "final_answer",
                            text: "Synthetic corresponding final",
                            type: "agentMessage"
                          },
                          {
                            phase: "partial_answer",
                            text: "Synthetic partial",
                            type: "agentMessage"
                          }
                        ],
                        status: "completed"
                      }
                    ])
              ]
            }
          });
        }
      }
    );
    const { child, events, exited } = await monitorAtStartup(
      t,
      { requests, socket, wsServer },
      ["--include-unnamed", "--thread", "watched"],
      false
    );
    await t.waitFor(() => {
      assert.ok(requests.some(({ method }) => method === "thread/read"));
    });
    const [owner] = connections;
    const terminal = (turn: unknown) => {
      owner.send(
        JSON.stringify({
          method: "turn/completed",
          params: { threadId: "watched", turn }
        })
      );
    };
    terminal({
      id: "correlated",
      itemsView: "notLoaded",
      status: "completed"
    });
    await t.waitFor(() => {
      assert.equal(events.length, 1);
    });
    assert.equal(events[0].finalMessage, "Synthetic corresponding final");
    assert.equal(events[0].threadName, null);
    missing = true;
    terminal({
      error: { message: "Synthetic failure" },
      id: "missing",
      itemsView: "notLoaded",
      status: "failed"
    });
    await t.waitFor(() => {
      assert.equal(events.length, 2);
    });
    assert.equal(events[1].event, "turnError");
    assert.equal(events[1].finalMessage, null);
    assert.match(z.string().parse(events[1].enrichmentError), /unavailable/u);
    terminal({
      id: "no-final",
      items: [
        {
          phase: "commentary",
          text: "Synthetic progress",
          type: "agentMessage"
        }
      ],
      status: "completed"
    });
    await t.waitFor(() => {
      assert.equal(events.length, 3);
    });
    assert.equal(events[2].finalMessage, null);
    assert.ok(
      events.every(
        ({ finalMessage }) => finalMessage !== "Synthetic stale final"
      )
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  for (const phase of ["thread/items/list", "thread/read"]) {
    it(`monitor deadline cancels terminal enrichment during ${phase} and releases both sockets`, async (t) => {
      let metadataReads = 0;
      let stalled = false;
      const { connections, requests, socket, wsServer } = await socketFixture(
        t,
        ({ message, reply }) => {
          if (message.method === "thread/read") {
            metadataReads += 1;
          }
          if (
            message.method === phase &&
            (phase !== "thread/read" || metadataReads > 1)
          ) {
            stalled = true;
          } else {
            reply(
              message.method === "thread/read"
                ? { thread: { status: "active" } }
                : { data: [] }
            );
          }
        }
      );
      const { events, exited } = await monitorAtStartup(
        t,
        { requests, socket, wsServer },
        [
          "--include-unnamed",
          "--thread",
          "watched",
          "--timeout-seconds",
          "0.6"
        ],
        false
      );
      await t.waitFor(() => {
        assert.ok(requests.some(({ method }) => method === "thread/read"));
      });
      const [owner] = connections;
      owner.send(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: "watched",
            turn: {
              id: "pending-enrichment",
              status: "completed",
              ...(phase === "thread/read"
                ? {
                    items: [
                      {
                        phase: "final_answer",
                        text: "Synthetic final",
                        type: "agentMessage"
                      }
                    ]
                  }
                : { itemsView: "notLoaded" })
            }
          }
        })
      );
      await t.waitFor(() => {
        assert.equal(stalled, true);
      });
      assert.deepEqual(await exited, [0, null]);
      assert.equal(events.length, 0);
      await t.waitFor(() => {
        assert.equal(connections.size, 0);
      });
    });
  }

  it("monitor never replays historical completed notifications after an idle inspection", async (t) => {
    const historical = {
      id: "historical-terminal",
      items: [],
      status: "completed"
    };
    const { connections, requests, socket, wsServer } = await socketFixture(
      t,
      ({ message, reply }) => {
        reply(
          message.method === "thread/read"
            ? { thread: { name: "Synthetic history", status: "idle" } }
            : { data: [historical] }
        );
      }
    );
    const { child, events, exited } = await monitorAtStartup(
      t,
      { requests, socket, wsServer },
      ["--include-initial", "--thread", "watched"],
      false
    );
    await t.waitFor(() => {
      assert.ok(requests.some(({ method }) => method === "thread/read"));
    });
    const [owner] = connections;
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: "idle", threadId: "watched" }
      })
    );
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: { threadId: "watched", turn: historical }
      })
    );
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: "systemError", threadId: "watched" }
      })
    );
    await t.waitFor(() => {
      assert.equal(events.at(-1)?.status, "systemError");
    });
    assert.ok(events.every(({ turnId }) => turnId !== historical.id));
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "watched",
          turn: { ...historical, id: "genuinely-distinct-terminal" }
        }
      })
    );
    await t.waitFor(() => {
      assert.equal(events.at(-1)?.turnId, "genuinely-distinct-terminal");
    });
    assert.equal(events.at(-1)?.finalMessage, null);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  it("monitor keeps unaffected baselines and captures buffered cross-thread startup events", async (t) => {
    let injected = false;
    const startupFixture = await socketFixture(
      t,
      ({ message, reply, connections: targets }) => {
        if (message.method === "thread/loaded/list") {
          reply({ data: ["first", "second"] });
        } else if (message.method === "thread/read") {
          if (
            !injected &&
            monitorParams.parse(message.params).threadId === "first"
          ) {
            injected = true;
            const [owner] = targets;
            owner.send(
              JSON.stringify({
                method: "thread/status/changed",
                params: { status: "active", threadId: "first" }
              })
            );
            owner.send(
              JSON.stringify({
                method: "thread/status/changed",
                params: { status: "active", threadId: "second" }
              })
            );
            owner.once("pong", () => {
              reply({ thread: { status: "active" } });
            });
            owner.ping();
          } else {
            reply({ thread: { status: "active" } });
          }
        } else {
          reply({ data: [] });
        }
      }
    );
    const { connections, requests } = startupFixture;
    const { child, events, exited } = await monitorAtStartup(
      t,
      startupFixture,
      ["--include-unnamed", "--include-initial", "--thread", "*"]
    );
    await t.waitFor(() => {
      assert.equal(
        events.filter(({ status }) => status === "active").length,
        2
      );
    });
    assert.ok(
      requests.some(
        ({ method, params }) =>
          method === "thread/read" &&
          monitorParams.parse(params).threadId === "second"
      )
    );
    const [owner] = connections;
    const fresh = { id: "second-fresh-failure", items: [], status: "failed" };
    owner.send(
      JSON.stringify({
        method: "turn/completed",
        params: { threadId: "second", turn: fresh }
      })
    );
    owner.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { status: "idle", threadId: "second" }
      })
    );
    await t.waitFor(() => {
      assert.equal(events.at(-1)?.status, "idle");
    });
    assert.ok(
      events.some(
        ({ turnId, previous }) => turnId === fresh.id && previous === "active"
      )
    );
    assert.equal(
      events.filter(
        ({ threadId, status }) => threadId === "second" && status === "active"
      ).length,
      1
    );
    assert.deepEqual(
      events
        .filter(({ status }) => status === "active")
        .map(({ threadId }) => threadId),
      ["first", "second"]
    );
    assert.equal(events.at(-1)?.previous, "active");
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    await t.waitFor(() => {
      assert.equal(connections.size, 0);
    });
  });

  for (const selection of ["explicit", "wildcard"]) {
    for (const includeUnnamed of [false, true]) {
      it(`monitor preserves named events and selects unnamed threads explicitly: ${selection}/${includeUnnamed}`, async (t) => {
        let unnamedName: string | null = null;
        let holdUnnamedRead = false;
        let releaseUnnamedRead: (() => void) | undefined;
        const { connections, requests, socket, wsServer } = await socketFixture(
          t,
          ({ message, reply }) => {
            if (message.method === "thread/loaded/list") {
              reply(
                (monitorParams.parse(message.params).cursor ?? "") === ""
                  ? { data: ["named"], nextCursor: "synthetic-page" }
                  : { data: ["unnamed"], nextCursor: null }
              );
            } else if (message.method === "thread/read") {
              const respond = () => {
                reply({
                  thread: {
                    name:
                      monitorParams.parse(message.params).threadId === "named"
                        ? "Synthetic Main"
                        : unnamedName,
                    status: "active"
                  }
                });
              };
              if (
                holdUnnamedRead &&
                monitorParams.parse(message.params).threadId === "unnamed"
              ) {
                holdUnnamedRead = false;
                releaseUnnamedRead = respond;
              } else {
                respond();
              }
            } else {
              reply({
                data: [{ completedAt: 0, id: "old-failure", status: "failed" }]
              });
            }
          }
        );
        const { child, events, exited } = await monitorAtStartup(
          t,
          { requests, socket, wsServer },
          [
            ...(includeUnnamed ? ["--include-unnamed"] : []),
            "--thread",
            selection === "wildcard" ? "*" : "named",
            ...(selection === "explicit" ? ["--thread", "unnamed"] : [])
          ],
          false
        );
        await t.waitFor(() => {
          assert.equal(
            requests.filter(({ method }) => method === "thread/read").length,
            2
          );
        });
        assert.equal(events.length, 0);
        holdUnnamedRead = !includeUnnamed;
        const [owner] = connections;
        const notify = (
          threadId: string,
          method: string,
          params: Record<string, unknown>
        ) => {
          owner.send(
            JSON.stringify({ method, params: { ...params, threadId } })
          );
        };
        const complete = (threadId: string, id: string, status: string) => {
          notify(threadId, "turn/completed", {
            turn: {
              id,
              status,
              ...(status === "failed"
                ? {
                    error: {
                      code: "model_not_found",
                      message: "Synthetic model failure"
                    }
                  }
                : {}),
              items: [
                {
                  phase: "commentary",
                  text: "Synthetic progress",
                  type: "agentMessage"
                },
                ...(status === "completed"
                  ? [
                      {
                        phase: "final_answer",
                        text: `Synthetic final ${id}`,
                        type: "agentMessage"
                      }
                    ]
                  : [])
              ]
            }
          });
        };
        for (const threadId of ["named", "unnamed"]) {
          complete(threadId, "completed", "completed");
          notify(threadId, "thread/status/changed", { status: "idle" });
          complete(threadId, "failure", "failed");
          complete(threadId, "failure", "failed");
          notify(threadId, "thread/status/changed", {
            status: "systemError"
          });
        }
        await t.waitFor(() => {
          assert.equal(events.length, includeUnnamed ? 8 : 4);
        });
        assert.equal(
          events.filter(({ threadId }) => threadId === "unnamed").length,
          includeUnnamed ? 4 : 0
        );
        for (const event of events) {
          assert.equal(
            event.threadName,
            event.threadId === "named" ? "Synthetic Main" : null
          );
          if (event.event === "turnCompleted") {
            assert.equal(event.finalMessage, "Synthetic final completed");
            assert.equal(event.previous, "active");
          } else if (event.event === "turnError") {
            assert.equal(event.finalMessage, null);
            assert.equal(
              z.looseObject({ code: z.string() }).parse(event.error).code,
              "model_not_found"
            );
          }
        }
        if (!includeUnnamed) {
          await t.waitFor(() => {
            assert.equal(typeof releaseUnnamedRead, "function");
          });
          releaseUnnamedRead?.();
        }
        notify("named", "thread/status/changed", { status: "idle" });
        await t.waitFor(() => {
          assert.equal(events.at(-1)?.threadId, "named");
          assert.equal(events.at(-1)?.status, "idle");
        });
        assert.equal(
          events.filter(({ threadId }) => threadId === "unnamed").length,
          includeUnnamed ? 4 : 0
        );
        const retained = events.length;
        unnamedName = "Synthetic renamed Main";
        complete("unnamed", "failure", "failed");
        notify("unnamed", "thread/status/changed", { status: "systemError" });
        notify("unnamed", "thread/status/changed", { status: "active" });
        complete("unnamed", "after-rename", "completed");
        notify("unnamed", "thread/status/changed", { status: "idle" });
        await t.waitFor(() => {
          assert.equal(
            events.length,
            retained + 3,
            JSON.stringify(events.slice(retained))
          );
        });
        assert.deepEqual(
          events.slice(retained).map(({ event }) => event),
          ["threadStatus", "turnCompleted", "threadStatus"]
        );
        assert.ok(
          events
            .slice(retained)
            .every(({ threadName }) => threadName === unnamedName)
        );
        assert.equal(
          events.at(-2)?.finalMessage,
          "Synthetic final after-rename"
        );
        unnamedName = null;
        notify("unnamed", "thread/status/changed", { status: "active" });
        complete("unnamed", "after-removal", "completed");
        notify("unnamed", "thread/status/changed", { status: "idle" });
        notify("named", "thread/status/changed", { status: "active" });
        await t.waitFor(() => {
          assert.equal(events.length, retained + 4 + (includeUnnamed ? 3 : 0));
        });
        child.kill("SIGTERM");
        assert.deepEqual(await exited, [0, null]);
        assert.ok(
          events
            .slice(retained + 3, -1)
            .every(({ threadName }) => threadName === null)
        );
        assert.equal(
          events.slice(retained + 3, -1).length,
          includeUnnamed ? 3 : 0
        );
        await t.waitFor(() => {
          assert.equal(connections.size, 0);
        });
      });
    }
  }

  for (const name of [undefined, "   "]) {
    it(`monitor excludes missing or blank names without reading terminal messages: ${JSON.stringify(name)}`, async (t) => {
      let nameReads = 0;
      const { connections, requests, socket, wsServer } = await socketFixture(
        t,
        ({ message, reply }) => {
          if (message.method === "thread/read") {
            nameReads += 1;
            reply({ thread: { name, status: "active" } });
          } else {
            reply({ data: [] });
          }
        }
      );
      const { child, events, exited } = await monitorAtStartup(
        t,
        { requests, socket, wsServer },
        ["--thread", "watched"],
        false
      );
      await t.waitFor(() => {
        assert.equal(nameReads, 1);
      });
      const [owner] = connections;
      owner.send(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: "watched",
            turn: {
              id: "unnamed-terminal",
              itemsView: "notLoaded",
              status: "completed"
            }
          }
        })
      );
      await t.waitFor(() => {
        assert.equal(nameReads, 2);
      });
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      assert.equal(events.length, 0);
      assert.ok(!requests.some(({ method }) => method === "thread/items/list"));
      await t.waitFor(() => {
        assert.equal(connections.size, 0);
      });
    });
  }

  for (const includeUnnamed of [false, true]) {
    it(`monitor reports name-read failures honestly and retains native errors: ${includeUnnamed}`, async (t) => {
      let nameReads = 0;
      const nativeError = {
        code: "model_not_found",
        message: "Synthetic model failure"
      };
      const { connections, requests, socket, wsServer } = await socketFixture(
        t,
        ({ message, reply, ws }) => {
          if (message.method === "thread/read") {
            nameReads += 1;
            if (nameReads === 1) {
              reply({
                thread: { name: "Synthetic initial name", status: "active" }
              });
            } else {
              ws.send(
                JSON.stringify({
                  error: {
                    code: -32_000,
                    message: "Synthetic metadata refusal"
                  },
                  id: message.id
                })
              );
            }
          } else {
            reply({ data: [] });
          }
        }
      );
      const { child, events, exited } = await monitorAtStartup(
        t,
        { requests, socket, wsServer },
        [
          ...(includeUnnamed ? ["--include-unnamed"] : []),
          "--thread",
          "watched",
          "--status",
          "failed"
        ],
        false
      );
      await t.waitFor(() => {
        assert.equal(nameReads, 1);
      });
      const [owner] = connections;
      owner.send(
        JSON.stringify({
          method: "error",
          params: {
            error: nativeError,
            threadId: "watched",
            turnId: "name-read-failure",
            willRetry: false
          }
        })
      );
      await t.waitFor(() => {
        assert.equal(events.length, 1);
      });
      assert.equal(events[0].threadName, null);
      assert.equal(events[0].turnId, "name-read-failure");
      if (includeUnnamed) {
        assert.equal(events[0].event, "turnError");
        assert.equal(events[0].finalMessage, null);
        assert.deepEqual(events[0].error, nativeError);
        assert.match(
          z.string().parse(events[0].enrichmentError),
          /Synthetic metadata refusal/u
        );
      } else {
        assert.equal(events[0].event, "inspection");
        assert.equal(events[0].status, "systemError");
        assert.equal(events[0].sourceEvent, "turnError");
        assert.deepEqual(events[0].nativeError, nativeError);
        assert.match(
          z.string().parse(events[0].error),
          /Synthetic metadata refusal/u
        );
        assert.ok(
          !requests.some(({ method }) => method === "thread/items/list")
        );
      }
      owner.send(
        JSON.stringify({
          method: "error",
          params: {
            error: nativeError,
            threadId: "watched",
            turnId: "name-read-failure",
            willRetry: false
          }
        })
      );
      owner.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { status: "idle", threadId: "watched" }
        })
      );
      await t.waitFor(() => {
        assert.equal(
          requests.filter(({ method }) => method === "thread/turns/list")
            .length,
          2
        );
      });
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      assert.equal(events.length, 1);
      await t.waitFor(() => {
        assert.equal(connections.size, 0);
      });
    });
  }
};

await suite("Server suites", { concurrency: 2 }, async () => {
  await Promise.all([
    suite(
      "MCP tools and native sessions",
      { concurrency },
      defineTests(mcpTests)
    ),
    suite(
      "Monitor and active-turn lifecycle",
      { concurrency },
      defineTests(monitorTests)
    )
  ]);
});
