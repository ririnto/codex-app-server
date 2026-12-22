import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { execa } from "execa";
import { load as yamlParser } from "js-yaml";
import relativeLinksRule, {
  markdownIt
} from "markdownlint-rule-relative-links";
import { lint } from "markdownlint/promise";
import { z } from "zod";

const root = fileURLToPath(new URL("../", import.meta.url));
const mcpSchema = z.looseObject({
  mcpServers: z.record(
    z.string(),
    z.looseObject({
      args: z.array(z.string()),
      command: z.string(),
      env: z.record(z.string(), z.string())
    })
  )
});
const workspaceSchema = z.looseObject({
  catalog: z.looseObject({ husky: z.string(), "npm-run-all2": z.string() })
});
const readJson = async <S extends z.ZodType>(
  directory: string,
  filename: string,
  schema: S
): Promise<z.infer<S>> => {
  const value: unknown = JSON.parse(
    await readFile(path.join(directory, filename), "utf-8")
  );
  return schema.parse(value);
};

const probeScript =
  '#!/bin/sh\nread -r input\npwd -P\nprintf "%s\\n" "$0" "$input" "$@"\nprintf "fixture stderr\\n" >&2\nexit 23\n';

const launchPaths = async (t: TestContext) => {
  const temporary = await mkdtempDisposable(
    path.join(tmpdir(), "claude plugin path ")
  );
  const directory = temporary.path;
  t.after(temporary.remove.bind(temporary));
  const installed = path.join(directory, "installed");
  const runners = path.join(directory, "runners");
  await Promise.all([mkdir(installed), mkdir(runners)]);
  await Promise.all([
    ...["codex-app-server", "codex-thread-monitor", "run-p"].map(
      async (name) => {
        await writeFile(path.join(installed, name), probeScript, {
          mode: 0o755
        });
      }
    ),
    ...["npm", "pnpm"].map(async (name) => {
      await writeFile(path.join(runners, name), probeScript, { mode: 0o755 });
    }),
    writeFile(path.join(runners, "git"), "#!/bin/sh\nprintf 'AGENTS.md\\0'\n", {
      mode: 0o755
    })
  ]);
  return { directory, installed, runners };
};

await test("MCP and monitor launch commands preserve both installed and package execution", async (t) => {
  const { directory, installed, runners } = await launchPaths(t);
  const plugin = path.join(directory, "plugin root");
  await cp(path.join(root, "skills"), path.join(plugin, "skills"), {
    recursive: true
  });
  const workspace = workspaceSchema.parse(
    yamlParser(await readFile(path.join(root, "pnpm-workspace.yaml"), "utf-8"))
  );
  const [manifest, defaultMcp, monitor, readme, skill] = await Promise.all([
    readJson(
      root,
      ".claude-plugin/plugin.json",
      z.object({ mcpServers: z.string() })
    ),
    readJson(root, ".mcp.json", mcpSchema),
    readJson(
      root,
      "skills/thread-control/assets/monitor.json",
      z.object({ command: z.string() })
    ),
    readFile(path.join(root, "README.md"), "utf-8"),
    readFile(
      path.join(root, "skills/thread-control/references/monitor.md"),
      "utf-8"
    )
  ]);
  const declaredMcpPath = await realpath(
    path.resolve(root, manifest.mcpServers)
  );
  const pluginRoot = await realpath(root);
  assert.ok(declaredMcpPath.startsWith(pluginRoot + path.sep));
  const declaredMcp = await readJson(
    pluginRoot,
    path.relative(pluginRoot, declaredMcpPath),
    mcpSchema
  );
  const claude = declaredMcp.mcpServers["codex-app-server"];
  const defaultClaude = defaultMcp.mcpServers["codex-app-server"];
  const shellExample =
    /^```sh\n(?<command>NODE_USE_SYSTEM_CA=1 [^\n]+)\n```$/gmu;
  const [claudeExample, monitorExample] = readme.matchAll(shellExample);
  const [skillExample] = skill.matchAll(shellExample);
  const cases = [
    ["Claude MCP", claude.command, claude.args, directory, plugin],
    [
      "Default Claude MCP",
      defaultClaude.command,
      defaultClaude.args,
      directory,
      plugin,
      undefined,
      defaultClaude.env
    ],
    [
      "README Claude MCP",
      "/bin/sh",
      ["-c", claudeExample?.groups?.command ?? ""],
      directory,
      plugin
    ],
    [
      "Monitor input",
      "/bin/sh",
      ["-c", monitor.command],
      directory,
      plugin,
      "codex-thread-monitor"
    ],
    [
      "Skill monitor",
      "/bin/sh",
      ["-c", skillExample?.groups?.command ?? ""],
      directory,
      plugin,
      "codex-thread-monitor"
    ],
    [
      "README monitor",
      "/bin/sh",
      ["-c", monitorExample?.groups?.command ?? ""],
      plugin,
      ".",
      "codex-thread-monitor"
    ]
  ] as const;
  await Promise.all(
    cases.map(async ([name, command, args, cwd, packagePath, tool, env]) => {
      await t.test(name, { concurrency: 2 }, async (testCase) => {
        const binary = tool ?? "codex-app-server";
        const launchArgs = args.map((arg) =>
          arg.replaceAll(`\${CLAUDE_PLUGIN_ROOT}`, plugin)
        );
        await Promise.all(
          [false, true].map(async (useInstalled) => {
            await testCase.test(
              useInstalled ? "installed binary" : "package runner",
              async () => {
                const result = await execa(command, launchArgs, {
                  cwd,
                  env: {
                    ...(env ?? claude.env),
                    PATH: useInstalled
                      ? [installed, runners].join(path.delimiter)
                      : runners
                  },
                  extendEnv: false,
                  input: "fixture input\n",
                  reject: false
                });
                assert.equal(result.exitCode, 23);
                assert.equal(result.stderr, "fixture stderr");
                const expected = [
                  await realpath(cwd),
                  useInstalled
                    ? path.join(installed, binary)
                    : path.join(runners, "npm"),
                  "fixture input",
                  ...(useInstalled
                    ? []
                    : [
                        "exec",
                        "--yes",
                        `--package=husky@${workspace.catalog.husky}`,
                        `--package=npm-run-all2@${workspace.catalog["npm-run-all2"]}`,
                        "--",
                        "npm",
                        "exec",
                        "--yes",
                        "--install-links",
                        `--package=${packagePath}`,
                        "--",
                        binary
                      ])
                ];
                assert.deepEqual(
                  result.stdout.split(
                    "\n",
                    tool === undefined ? undefined : expected.length
                  ),
                  expected
                );
              }
            );
          })
        );
      });
    })
  );
});

await test(
  "staged checks prefer run-p on PATH and keep pnpm exec when absent",
  { concurrency: 2 },
  async (t) => {
    const { directory, installed, runners } = await launchPaths(t);
    await Promise.all(
      [false, true].map(async (useInstalled) => {
        await t.test(
          useInstalled ? "installed binary" : "package runner",
          async () => {
            const result = await execa(
              process.execPath,
              [path.join(root, ".husky/check-staged.ts")],
              {
                cwd: directory,
                env: {
                  PATH: useInstalled
                    ? [installed, runners].join(path.delimiter)
                    : runners
                },
                extendEnv: false,
                input: "fixture input\n",
                reject: false
              }
            );
            assert.equal(result.exitCode, 1);
            assert.equal(result.stderr, "fixture stderr");
            assert.deepEqual(result.stdout.split("\n"), [
              "Running checks for staged paths: check:markdownlint-cli2, check:ultracite",
              await realpath(directory),
              useInstalled
                ? path.join(installed, "run-p")
                : path.join(runners, "pnpm"),
              "fixture input",
              ...(useInstalled ? [] : ["exec", "run-p"]),
              "check:markdownlint-cli2",
              "check:ultracite"
            ]);
          }
        );
      })
    );
  }
);

await test("the installed-root skill resolves its references", async () => {
  await using temporary = await mkdtempDisposable(
    path.join(tmpdir(), "claude-plugin-layout-")
  );
  const installed = temporary.path;
  await cp(path.join(root, "skills"), path.join(installed, "skills"), {
    recursive: true
  });
  const directory = path.join(installed, "skills/thread-control");
  await Promise.all(
    ["SKILL.md", "references/monitor.md", "references/lifecycle.md"].map(
      async (filename) => {
        const source = path.join(directory, filename);
        const result = await lint({
          config: {
            default: false,
            "relative-links": { root_path: installed }
          },
          customRules: [relativeLinksRule],
          markdownItFactory: () => markdownIt,
          strings: { [source]: await readFile(source, "utf-8") }
        });
        assert.deepEqual(result[source], [], filename);
      }
    )
  );
});
