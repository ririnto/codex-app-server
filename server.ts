#!/usr/bin/env node
import {
  isCallToolResult,
  isSpecType,
  McpServer
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

import { registerCatalogTools } from "#lib/catalog";
import { registerMcpTool } from "#lib/mcp-tool";
import { createNativeSessions } from "#lib/native-session";
import { refusal } from "#lib/policy";
import { closeQueues, registerQueueTools } from "#lib/queue";
import { SessionTransport } from "#lib/session-transport";
import { registerThreadAdminTools } from "#lib/thread-admin";
import { registerThreadTools } from "#lib/thread-tools";
import { registerTurnTools } from "#lib/turn-tools";

/**
 * Expose the running Codex app-server as a stdio MCP server.
 * Immediate calls close their own connection.
 * Authorized queued messages retain a bounded delivery connection.
 * It starts no daemon and retains no persistent message queue.
 * Archive, unarchive, and delete threads with the native `codex archive|unarchive|delete --remote unix://` commands.
 */

const stopped = Promise.withResolvers<undefined>();
const lifetime = new AbortController();
let closeNative: (() => void) | undefined;
const stop = () => {
  stopped.resolve(undefined);
};
const transport = new SessionTransport(() => {
  lifetime.abort();
  closeQueues();
  closeNative?.();
  stop();
});
const running = serveStdio(
  async ({ era }) => {
    const modern = era === "modern";
    const { server } = new McpServer(
      { name: "codex-app-server", version: "1" },
      {
        capabilities: {
          ...(modern ? {} : { logging: {} }),
          tools: { listChanged: true }
        },
        instructions: [
          "Use the running Codex app-server through its Unix control socket.",
          "This MCP server starts no daemon; authorized messages may queue in memory until active work ends.",
          "Server-initiated requests, including approvals, receive a refusal from this client.",
          "Do not use these tools to poll for status or replace native Codex delegation.",
          "Read a thread with codex_threads and codex_tail before steering it.",
          "codex_send queues active threads; codex_steer queues by default and explicit steering requires verified provider support.",
          "Use codex_queue_summary for a read-only overview and codex_queue for detailed receipts or authorized cancellation.",
          "Keep one writer per thread.",
          "Do not start a turn when its last turn is in progress or another host holds the thread.",
          "An active-writer error means another host holds the thread.",
          "Find that host through thread-writer-locks/THREAD_ID.lock under CODEX_HOME (default ~/.codex) and let it release the thread.",
          "Do not delete writer locks or force a second writer.",
          "Use codex_start, codex_send, codex_steer, codex_interrupt, codex_fork, codex_rename, codex_goal, and codex_compact only under a direct human instruction or an assigned contract authorizing that steering.",
          "Every native ClientRequest method has its own schema-derived tool; use host tool search to load it.",
          "Native mutating tools require the same authorization and writer rules as curated adapters.",
          "Credit consumption and thread archive, unarchive, and delete are refusal-only tools.",
          "codex_methods lists the installed Codex's methods and params schemas when its schema generation succeeds.",
          "Reset-credit consumption requires a separate direct human instruction outside this tool.",
          "Only the explicitly designated coordinating session reads usage with account/rateLimits/read.",
          "Do not delegate usage or monitoring duties.",
          "codex_mcp_tool calls a configured MCP tool inside a temporary ephemeral thread and may perform writes.",
          "Use native codex archive|unarchive|delete --remote unix:// for thread cleanup, with an authorized thread ID or name.",
          "For a custom socket, use --remote unix://PATH with the same socket as CODEX_APP_SERVER_SOCKET.",
          "Archive only after pending work ends.",
          "Delete only when the transcript is no longer needed.",
          "codex_methods refreshes native tools and provides unfamiliar parameter schemas.",
          "Keep thread, Page, and session IDs, credentials, and raw output out of tracked files.",
          "Summarize results."
        ].join(" ")
      }
    );

    const tools = new Map<string, import("./lib/types.d.ts").RegisteredTool>();
    const registerTool: import("./lib/types.d.ts").ToolRegistry["registerTool"] =
      (name, config, handler) => {
        if (tools.has(name)) {
          throw new Error(`Duplicated curated tool: ${name}`);
        }
        const schema = z.object(config.inputSchema ?? {});
        const definition = {
          ...config,
          inputSchema: z.toJSONSchema(schema, { io: "input" }),
          name
        };
        if (!isSpecType.Tool(definition)) {
          throw new TypeError(`Invalid MCP tool definition: ${name}`);
        }
        tools.set(name, {
          definition,
          handler: async (args, extra) =>
            await handler(await schema.parseAsync(args ?? {}), extra)
        });
      };
    const registry = Object.assign(tools, { registerTool });
    registerThreadTools(registry);
    registerTurnTools(registry);
    registerThreadAdminTools(registry);
    registerMcpTool(registry);
    registerQueueTools(registry);
    const native = createNativeSessions(server);
    closeNative?.();
    closeNative = native.close;
    const refresh = await registerCatalogTools(
      registry,
      server,
      native.request,
      { modern, signal: lifetime.signal }
    );
    server.setRequestHandler("tools/list", async () => {
      await refresh();
      return { tools: [...registry.values()].map((tool) => tool.definition) };
    });
    server.setRequestHandler("tools/call", async (request, { mcpReq }) => {
      let result: import("@modelcontextprotocol/server").CallToolResult;
      try {
        const selected = registry.get(request.params.name);
        if (
          selected?.method !== undefined &&
          selected.method !== "" &&
          refusal(selected.method, modern) === null
        ) {
          await refresh({ regenerate: false });
        }
        const tool = registry.get(request.params.name);
        if (!tool) {
          throw new Error(`Unknown tool: ${request.params.name}`);
        }
        mcpReq.signal.throwIfAborted();
        const value = await tool.handler(
          request.params.arguments ?? {},
          mcpReq
        );
        if (!isCallToolResult(value)) {
          throw new TypeError("Tool returned an invalid MCP result");
        }
        result = value;
      } catch (error) {
        result = {
          content: [
            {
              text:
                error instanceof Error ? error.message : "Tool request failed",
              type: "text"
            }
          ],
          isError: true
        };
      }
      return result;
    });

    return server;
  },
  { transport }
);
process.stdin.once("error", stop);
process.stdout.once("error", stop);
try {
  await stopped.promise;
} finally {
  process.stdin.removeListener("error", stop);
  process.stdout.removeListener("error", stop);
  await transport.close();
  await running.close();
}
