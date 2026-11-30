import assert from "node:assert/strict";
import { test } from "node:test";

import { applyFixes } from "markdownlint";
import { lint } from "markdownlint/sync";

import noEmDash from "../rules/no-em-dash.ts";

await Promise.all(
  (
    [
      ["Read the guide \u2014 then run the check.\n", [[1, 16]]],
      ["Read the guide, then run the check.\n", []],
      ["# A heading \u2014 an example\n", []],
      ['> A quoted \u2014 phrase.\n\n"An exact \u2014 quotation."\n', []],
      ["Use `input \u2014 output` here.\n", []],
      ["Use <code>input \u2014 output</code> here.\n", [[1, 17]]],
      ["```text\nInput \u2014 output\n```\n", []],
      ["Use [the guide](https://example.org/a\u2014b).\n", []],
      [
        "\u2014 outside quotes.\n\n> [!NOTE]\n> Alert \u2014 text.\n",
        [
          [1, 1],
          [4, 9]
        ]
      ]
    ] as const
  ).map(async ([markdown, locations]) => {
    await test(`checks em-dash locations in ${JSON.stringify(markdown)}`, () => {
      const { markdown: errors = [] } = lint({
        config: { default: false, "docs/no-em-dash": true },
        customRules: [noEmDash],
        strings: { markdown }
      });
      assert.deepEqual(
        errors.map(({ errorRange, lineNumber }) => [
          lineNumber,
          errorRange?.[0]
        ]),
        locations
      );
      assert.equal(applyFixes(markdown, errors), markdown);
    });
  })
);
