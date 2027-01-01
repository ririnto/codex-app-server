import { createHash } from "node:crypto";

import { isSpecType } from "@modelcontextprotocol/server";
import { z } from "zod";

import { refusal, USAGE_METHODS } from "#lib/policy";
import { loadProtocol, parameterSchema, validateRequest } from "#lib/schema";

const READ_ONLY_METHODS = new Set([
  "config/read",
  "configRequirements/read",
  "fs/readFile",
  "model/list",
  "modelProvider/capabilities/read",
  "thread/goal/get",
  "thread/loaded/list",
  "thread/read"
]);

/**
 * Derive a stable method name, using a digest for ambiguous, reserved, or overlong spellings.
 * Ordinary alphanumeric path segments retain case and replace slashes with underscores.
 */
export const toolName = (method: string, reserved: Set<string>) => {
  const readable = `codex_${method.replaceAll("/", "_")}`;
  return /^[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)*$/u.test(method) &&
    readable.length <= 128 &&
    !reserved.has(readable) &&
    !readable.startsWith("codex_method_")
    ? readable
    : `codex_method_${createHash("sha256").update(method).digest("hex")}`;
};

const classification = (entry: { method: string }, kind: string) => {
  let value;
  if (kind === "clientRequest" && READ_ONLY_METHODS.has(entry.method)) {
    value = "read";
  } else if (kind === "clientRequest") {
    value = "mutating";
  } else {
    value = "discovery_only";
  }
  return value;
};

/**
 * Derive the full native tool catalog without converting schemas through Zod.
 * Refused methods remain discoverable as tools whose callbacks never open a connection.
 */
export const deriveTools = (
  protocol: Awaited<ReturnType<typeof loadProtocol>>,
  reserved: Set<string>,
  request: ReturnType<
    typeof import("./native-session.ts").createNativeSessions
  >["request"],
  { modern, signal }: { modern: boolean; signal: AbortSignal }
) => {
  const names = new Set(reserved);
  return protocol.protocols.clientRequest.map((entry) => {
    const name = toolName(entry.method, reserved);
    if (names.has(name)) {
      throw new Error(`Duplicated native tool name: ${name}`);
    }
    names.add(name);
    const readOnly = READ_ONLY_METHODS.has(entry.method);
    const reason = refusal(entry.method, modern);
    const { inputSchema, wrapped } = parameterSchema(
      entry.params,
      entry.request.required?.includes("params") ?? false
    );
    let authorization =
      "Use only under a direct human instruction or assigned contract authorizing this mutation. ";
    if (reason !== null && reason !== "") {
      authorization = `Refusal-only tool: ${reason}. `;
    } else if (readOnly) {
      authorization = "Use only for authorized inspection. ";
    }
    const definition = {
      annotations: {
        destructiveHint: !readOnly,
        openWorldHint: false,
        readOnlyHint: readOnly
      },
      description:
        `Native app-server method ${entry.method}; class: ${readOnly ? "read" : "mutating"}. ${
          authorization
        }${
          USAGE_METHODS.has(entry.method)
            ? "Only the explicitly designated coordinating session reads usage. Do not delegate usage or monitoring duties. "
            : ""
        }Keep one writer per thread and read it before steering. ` +
        `Never start a turn while its last turn is in progress or another host holds it. ` +
        `Let the native writer release its lock; never delete locks or force a second writer. ` +
        `Prefer guarded codex_send, codex_steer, and codex_interrupt for turn operations. ` +
        `Server-initiated requests, including approvals, are refused. ${
          wrapped
            ? "Supply native parameters in the params argument; null and union schemas retain their native meaning."
            : "Supply native parameter fields directly."
        } ${
          entry.method.startsWith("command/exec")
            ? "Connection-scoped process IDs belong to the pending command/exec call; use follow-up tools concurrently. Streamed outputDelta notifications are included in its final result. "
            : ""
        }${
          reason === null && ["fs/watch", "fs/unwatch"].includes(entry.method)
            ? "Watch connections persist until fs/unwatch or MCP closure; fs/changed events use standard MCP logging. "
            : ""
        }`,
      inputSchema,
      name
    };
    if (!isSpecType.Tool(definition)) {
      throw new TypeError(`Invalid MCP tool definition: ${name}`);
    }
    return {
      definition,
      handler: async (
        args: Record<string, unknown>,
        extra?: { signal: AbortSignal }
      ) => {
        let result;
        if (reason !== null && reason !== "") {
          result = { content: [{ text: reason, type: "text" }], isError: true };
        } else {
          extra?.signal.throwIfAborted();
          if (wrapped && Object.keys(args).some((key) => key !== "params")) {
            throw new Error(
              `Only the params argument is accepted for ${entry.method}`
            );
          }
          if (!entry.params && Object.keys(args).length) {
            throw new Error(`No parameters are accepted for ${entry.method}`);
          }
          let params;
          if (entry.params) {
            params = wrapped ? args.params : args;
          }
          await validateRequest(entry.method, params, signal);
          extra?.signal.throwIfAborted();
          result = await request(entry.method, params, extra);
        }
        return result;
      },
      method: entry.method
    };
  });
};

/**
 * Refresh the native tool registry atomically on discovery, notifying hosts after schema changes.
 * A failed generation retains the last successful list and native calls still require current validation.
 */
export const registerCatalogTools = async (
  registry: import("./types.d.ts").Registry,
  server: import("@modelcontextprotocol/server").McpServer["server"],
  request: ReturnType<
    typeof import("./native-session.ts").createNativeSessions
  >["request"],
  { modern, signal }: { modern: boolean; signal: AbortSignal }
) => {
  const reserved = new Set([...registry.keys(), "codex_methods"]);
  let current:
    | (Awaited<ReturnType<typeof loadProtocol>> & {
        tools: ReturnType<typeof deriveTools>;
      })
    | undefined;
  let pending: Promise<void> | undefined;
  let refreshError: Error | undefined;
  const refresh = async ({ regenerate = true } = {}) => {
    if (pending) {
      await pending;
      return;
    }
    pending = (async () => {
      try {
        const protocol = await loadProtocol({ refresh: regenerate, signal });
        refreshError = undefined;
        if (
          current?.version === protocol.version &&
          current?.hash === protocol.hash
        ) {
          return;
        }
        const tools = deriveTools(protocol, reserved, request, {
          modern,
          signal
        });
        for (const tool of current?.tools ?? []) {
          registry.delete(tool.definition.name);
        }
        for (const tool of tools) {
          registry.set(tool.definition.name, tool);
        }
        current = { ...protocol, tools };
        if (server.transport !== undefined) {
          await server.sendToolListChanged();
        }
      } catch (error) {
        refreshError =
          error instanceof Error
            ? error
            : new Error("Native catalog refresh failed");
        if (!signal.aborted) {
          console.error(
            `codex-app-server: native catalog refresh failed: ${refreshError.message}`
          );
        }
      }
    })();
    try {
      await pending;
    } finally {
      pending = undefined;
    }
  };
  registry.registerTool(
    "codex_methods",
    {
      annotations: {
        destructiveHint: false,
        openWorldHint: false,
        readOnlyHint: true
      },
      description:
        "Discover installed native methods and their parameter schemas, refreshing per-method tools and notifying the host on version or schema changes. " +
        "ClientRequest methods have individual tools; other protocol directions are discovery-only. " +
        "Credit consumption and thread archive, unarchive, and delete have refusal-only tools. " +
        "Mutating methods require direct human instruction or an assigned contract, and one writer per thread. " +
        "Use the host's native tool search to load individual schemas on demand.",
      inputSchema: {
        kind: z
          .enum([
            "clientRequest",
            "clientNotification",
            "serverRequest",
            "serverNotification"
          ])
          .optional()
          .describe(
            "Protocol direction; defaults to clientRequest. Other directions are discovery-only."
          ),
        method: z
          .string()
          .optional()
          .describe(
            "Exact native method name, returning its parameter schema."
          ),
        prefix: z
          .string()
          .optional()
          .describe("Optional namespace prefix such as thread or fs.")
      }
    },
    async ({ kind = "clientRequest", method, prefix }) => {
      await refresh();
      if (refreshError !== undefined) {
        throw refreshError;
      }
      if (current === undefined) {
        throw new Error("Native catalog is unavailable");
      }
      return {
        content: [
          {
            text: JSON.stringify(
              current.protocols[kind]
                .filter((entry) => {
                  if (method !== undefined && method !== "") {
                    return entry.method === method;
                  }
                  if (prefix === undefined || prefix === "") {
                    return true;
                  }
                  const normalizedPrefix = prefix.replace(/\/$/u, "");
                  return (
                    entry.method === normalizedPrefix ||
                    entry.method.startsWith(`${normalizedPrefix}/`)
                  );
                })
                .map((entry) => ({
                  class: classification(entry, kind),
                  kind,
                  method: entry.method,
                  ...(method !== undefined && method !== "" && entry.params
                    ? { params: parameterSchema(entry.params).native }
                    : {}),
                  tool:
                    kind === "clientRequest"
                      ? toolName(entry.method, reserved)
                      : "discovery_only",
                  ...(kind === "clientRequest" &&
                  refusal(entry.method, modern) !== null
                    ? { refusal: refusal(entry.method, modern) }
                    : {})
                })),
              null,
              1
            ),
            type: "text"
          }
        ]
      };
    }
  );
  await refresh();
  return refresh;
};
