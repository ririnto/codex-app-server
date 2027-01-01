/**
 * Reserve reset-credit consumption for a separate direct human instruction.
 */
export const BLOCKED_METHODS = new Set([
  "account/rateLimitResetCredit/consume"
]);

/**
 * Route thread cleanup to the native CLI, whose commands carry the cleanup rules.
 */
export const NATIVE_CLI_METHODS = new Set([
  "thread/archive",
  "thread/delete",
  "thread/unarchive"
]);

/**
 * Reserve usage reads for the explicitly designated coordinating session.
 */
export const USAGE_METHODS = new Set([
  "account/rateLimits/read",
  "account/usage/read"
]);

/**
 * Return the refusal text for a method this server never sends, or null.
 */
export const refusal = (method: string, modern: boolean) => {
  let reason = null;
  if (BLOCKED_METHODS.has(method)) {
    reason = `${method} requires a separate direct human instruction`;
  } else if (NATIVE_CLI_METHODS.has(method)) {
    reason = `${method} runs through the native codex archive|unarchive|delete --remote unix:// command`;
  } else if (modern && (method === "fs/watch" || method === "fs/unwatch")) {
    reason = `${method} requires a legacy MCP connection for filesystem watch events`;
  }
  return reason;
};
