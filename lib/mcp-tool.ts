import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { openClient } from "#lib/connection";

const toolResult = CallToolResultSchema.extend({
  isError: z
    .boolean()
    .nullish()
    .transform((value) => value ?? undefined),
  structuredContent: CallToolResultSchema.shape.structuredContent
    .nullable()
    .transform((value) => value ?? undefined)
});

/**
 * Register the configured MCP tool proxy using a temporary ephemeral thread.
 */
export const registerMcpTool = (
  server: import("./types.d.ts").ToolRegistry
) => {
  server.registerTool(
    "codex_mcp_tool",
    {
      description:
        "Call an MCP tool configured in Codex inside a temporary ephemeral thread rooted at this server's working directory. " +
        "This creates a thread without starting an agent turn; the called tool may read or write. " +
        "Use only a configured server/tool and arguments authorized for the requested operation. " +
        "For example, codex_apps exposes Page tools as chatgpt_space.*. " +
        "Keep Page/session IDs, credentials, and raw output out of tracked files.",
      inputSchema: {
        arguments: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Arguments for the configured MCP tool; defaults to an empty object. Verify authorization before any write."
          ),
        server: z
          .string()
          .describe(
            "Configured Codex MCP server name, such as codex_apps; resolved by the running daemon."
          ),
        tool: z
          .string()
          .describe(
            "Exact tool name exposed by that MCP server, such as chatgpt_space.read_page; inspect its schema before calling."
          )
      }
    },
    async (
      { arguments: toolArguments = {}, server: serverName, tool },
      { signal }
    ) => {
      const client = await openClient({ signal });
      try {
        const { thread } = z
          .looseObject({ thread: z.looseObject({ id: z.string() }) })
          .parse(
            await client.request("thread/start", {
              cwd: process.cwd(),
              ephemeral: true
            })
          );
        return toolResult.parse(
          await client.request("mcpServer/tool/call", {
            arguments: toolArguments,
            server: serverName,
            threadId: thread.id,
            tool
          })
        );
      } finally {
        client.close();
      }
    }
  );
};
