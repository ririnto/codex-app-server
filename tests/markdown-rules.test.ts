import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { execa } from "execa";
import { applyFixes } from "markdownlint";
import { lint } from "markdownlint/sync";

import boxDrawing from "../rules/no-box-drawing.ts";
import noRelativeSkillLinks from "../rules/no-relative-skill-links.ts";
import proseFormat from "../rules/prose-format.ts";
import skillFrontmatter from "../rules/skill-frontmatter.ts";
import tableSeparators from "../rules/table-separators.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const violations = (input: string) =>
  lint({
    config: { default: false, "docs/no-box-drawing": true },
    customRules: [boxDrawing],
    strings: { input }
  }).input.map(({ lineNumber, errorRange, ruleNames }) => ({
    lineNumber,
    range: errorRange,
    ruleNames
  }));

await test("the diagram rule accepts ASCII markers and Unicode outside the box drawing block", () => {
  assert.deepEqual(violations("+-- parent\n| child\n\u24FF\u2580\n"), []);
});

await test("the diagram rule rejects every box drawing code point at its column", () => {
  for (let codePoint = 0x25_00; codePoint <= 0x25_7f; codePoint += 1) {
    assert.deepEqual(violations(`ok ${String.fromCodePoint(codePoint)}\n`), [
      {
        lineNumber: 1,
        range: [4, 1],
        ruleNames: ["docs/no-box-drawing"]
      }
    ]);
  }
});

await test("the diagram rule reports the first violation on each fenced code line", () => {
  assert.deepEqual(
    violations(
      "```text\n\u251C\u2500\u2500 child\n\u2514\u2500\u2500 child\n```\n"
    ),
    [
      {
        lineNumber: 2,
        range: [1, 1],
        ruleNames: ["docs/no-box-drawing"]
      },
      {
        lineNumber: 3,
        range: [1, 1],
        ruleNames: ["docs/no-box-drawing"]
      }
    ]
  );
});

await test("the diagram rule keeps the first UTF-16 column on CRLF lines", () => {
  assert.deepEqual(
    violations("\u{1F600}\t\u251C\u2500\r\nx\t\u2514\u2500\r\n"),
    [
      {
        lineNumber: 1,
        range: [4, 1],
        ruleNames: ["docs/no-box-drawing"]
      },
      {
        lineNumber: 2,
        range: [3, 1],
        ruleNames: ["docs/no-box-drawing"]
      }
    ]
  );
});

await test("the repository CLI configuration loads and enforces the diagram rule", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-markdown-rule-"));
  t.after(async () => {
    await rm(directory, { force: true, recursive: true });
  });
  const filename = path.join(directory, "diagram.md");
  await writeFile(filename, "# Diagram\n\n```text\n+-- child\n```\n");
  const args = [
    "--config",
    path.join(root, ".markdownlint-cli2.jsonc"),
    filename
  ];
  const validResult = await execa("markdownlint-cli2", args, {
    cwd: root,
    preferLocal: true
  });
  assert.equal(validResult.exitCode, 0);
  await writeFile(
    filename,
    "# Diagram\n\n```text\n\u2514\u2500\u2500 child\n```\n"
  );
  const result = await execa("markdownlint-cli2", args, {
    cwd: root,
    preferLocal: true,
    reject: false
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /docs\/no-box-drawing/u);
});

await test("the common prose rule detects joins and preserves literals and separate table cells", async () => {
  const config = { default: false, "docs/prose-format": true };
  const valid = await readFile(
    new URL("fixtures/prose-format/valid.md.txt", import.meta.url),
    "utf-8"
  );
  const invalid = await readFile(
    new URL("fixtures/prose-format/invalid.md.txt", import.meta.url),
    "utf-8"
  );
  const errors = lint({
    config,
    customRules: [proseFormat],
    strings: { invalid, valid }
  });
  assert.deepEqual(errors.valid, []);
  assert.deepEqual(
    errors.invalid.map(({ lineNumber, errorDetail }) => [
      lineNumber,
      errorDetail
    ]),
    [1, 3, 5, 7, 9, 12, 14, 16].map((line) => [
      line,
      line === 7 || line === 16
        ? "Do not join prose with semicolons."
        : "Put each sentence on its own source line."
    ])
  );
  assert.equal(applyFixes(invalid, errors.invalid), invalid);
});

await test("the common profile checks table delimiters and packaged skill links and frontmatter", () => {
  const link = "Use [the skill](../target/SKILL.md).\n";
  const errors = lint({
    config: {
      default: false,
      "docs/no-relative-skill-links": { paths: ["skills/"] },
      "docs/skill-frontmatter": true,
      "docs/table-separators": true
    },
    customRules: [noRelativeSkillLinks, skillFrontmatter, tableSeparators],
    strings: {
      "README.md": link,
      "skills/example/SKILL.md": "# Skill\n",
      "skills/example/guide.md": link,
      "skills/valid/SKILL.md": "---\nname: valid\n---\n\n# Skill\n",
      table: "| Heading |\n| ---- |\n| Value |\n"
    }
  });
  assert.deepEqual(errors["README.md"], []);
  assert.deepEqual(errors["skills/valid/SKILL.md"], []);
  assert.deepEqual(errors["skills/example/SKILL.md"][0]?.ruleNames, [
    "docs/skill-frontmatter"
  ]);
  assert.deepEqual(errors["skills/example/guide.md"][0]?.ruleNames, [
    "docs/no-relative-skill-links"
  ]);
  assert.equal(
    applyFixes("| Heading |\n| ---- |\n| Value |\n", errors.table),
    "| Heading |\n| --- |\n| Value |\n"
  );
});

await test("the script suffix check covers tracked and unignored paths", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-script-suffix-"));
  t.after(async () => {
    await rm(directory, { force: true, recursive: true });
  });
  const fixtureEnvironment = {
    cwd: directory,
    env: { PATH: process.env.PATH },
    extendEnv: false
  };
  const check = async () =>
    await execa(
      process.execPath,
      [path.join(root, "rules/check-typescript-scripts.ts")],
      {
        ...fixtureEnvironment,
        reject: false
      }
    );
  await execa("git", ["init", "--quiet"], fixtureEnvironment);
  await writeFile(path.join(directory, ".gitignore"), "ignored.cjs\n");
  await writeFile(path.join(directory, "ignored.cjs"), "");
  await writeFile(path.join(directory, "script.ts"), "");
  const control = await check();
  assert.equal(control.exitCode, 0, control.stderr);
  await writeFile(path.join(directory, "tracked.cjs"), "");
  await execa("git", ["add", "tracked.cjs"], fixtureEnvironment);
  await writeFile(path.join(directory, "untracked.mjs"), "");
  const result = await check();
  assert.equal(result.exitCode, 1, result.stderr);
  assert.match(result.stderr, /"tracked\.cjs":/u);
  assert.match(result.stderr, /"untracked\.mjs":/u);
  assert.doesNotMatch(result.stderr, /ignored\.cjs/u);
});
