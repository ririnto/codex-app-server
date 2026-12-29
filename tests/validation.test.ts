import assert from "node:assert/strict";
import { test } from "node:test";

import { validateIssueForms } from "../.github/scripts/check-issue-forms.ts";
import { validatePluginVersions } from "../release/check-plugin-version.ts";

const validIssueForm = `name: Bug report
description: Report a reproducible defect.
body:
  - type: textarea
    id: problem
    attributes:
      label: Problem
      description: Describe the defect and its effect.
    validations:
      required: true
  - type: textarea
    id: evidence
    attributes:
      label: Evidence
      description: Provide concrete evidence.
    validations:
      required: true
  - type: textarea
    id: scope
    attributes:
      label: Scope
      description: Identify the affected scope.
    validations:
      required: true
  - type: textarea
    id: acceptance
    attributes:
      label: Acceptance
      description: State the observable acceptance criteria.
    validations:
      required: true
  - type: textarea
    id: ownership_next_action
    attributes:
      label: Ownership And Next Action
      description: Name the owner and next action.
    validations:
      required: true
`;

await test("issue form validator accepts the supported textarea schema", () => {
  assert.deepEqual(
    validateIssueForms([
      { content: validIssueForm, source: "bug_report.yaml" }
    ]),
    []
  );
});

await test("issue form validator rejects malformed YAML", () => {
  const errors = validateIssueForms([
    { content: "name: [\n", source: "bug_report.yaml" }
  ]);
  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    /bug_report\.yaml:\d+: issue form must contain valid YAML/u
  );
});

await test("issue form validator requires long names, top-level strings, and a body", () => {
  const content = "name: bug\ndescription: ''\nbody: []\n";
  const errors = validateIssueForms([{ content, source: "improvement.yaml" }]);
  assert.equal(errors.length, 3);
  assert.match(errors[0], /top-level description must be a non-empty string/u);
  assert.match(errors[1], /name must contain more than 3 characters/u);
  assert.match(errors[2], /top-level body must be a non-empty array/u);
  const unicodeErrors = validateIssueForms([
    {
      content:
        "name: '\u{1F600}\u{1F600}\u{1F600}'\ndescription: valid\nbody: []\n",
      source: "unicode.yaml"
    }
  ]);
  assert.ok(
    unicodeErrors.some((error) =>
      error.includes("name must contain more than 3 characters")
    )
  );
});

await test("issue form validator enforces the textarea field contract and id syntax", () => {
  const content = validIssueForm
    .replace(
      "  - type: textarea\n    id: problem",
      "  - type: input\n    id: problem!"
    )
    .replace("    id: evidence\n", "")
    .replace("      label: Evidence\n", "      label: ''\n")
    .replace(
      "      description: Provide concrete evidence.\n",
      "      description: ''\n"
    )
    .replace(
      "    validations:\n      required: true\n  - type: textarea\n    id: scope",
      "    validations:\n      required: false\n  - type: textarea\n    id: scope"
    );
  const errors = validateIssueForms([{ content, source: "bug_report.yaml" }]);
  assert.ok(
    errors.some((error) => error.includes("must use the textarea type"))
  );
  assert.ok(
    errors.some((error) => error.includes("id may contain only letters"))
  );
  assert.ok(
    errors.some((error) => error.includes("must have a non-empty string id"))
  );
  assert.ok(
    errors.some((error) => error.includes("must have a non-empty string label"))
  );
  assert.ok(
    errors.some((error) =>
      error.includes("must have a non-empty string description")
    )
  );
  assert.ok(errors.some((error) => error.includes("must require a response")));
});

await test("issue form validator rejects duplicate field ids and labels", () => {
  const content = validIssueForm
    .replace("id: evidence", "id: problem")
    .replace("label: Evidence", "label: Problem");
  const errors = validateIssueForms([{ content, source: "bug_report.yaml" }]);
  assert.ok(errors.some((error) => error.includes("repeats field id problem")));
  assert.ok(
    errors.some((error) => error.includes("repeats field label Problem"))
  );
});

await test("issue form names must be unique across discovered forms", () => {
  const duplicateName = validIssueForm.replace(
    "name: Bug report",
    "name: BUG REPORT"
  );
  const forms = [
    { content: validIssueForm, source: "bug_report.yaml" },
    { content: duplicateName, source: "duplicate.yaml" }
  ];
  const errors = validateIssueForms(forms);
  assert.ok(
    errors.some((error) =>
      error.includes("name must be unique across issue forms")
    )
  );
});

await test("plugin version validation accepts matching calendar date releases", () => {
  for (const version of [
    "2000.2.29-1",
    "2024.2.29-1",
    "2026.1.12-12",
    "2026.9.30-9",
    "2026.9.30-10",
    "2026.10.1-1",
    "2026.12.1-1",
    "2026.11.27-12"
  ]) {
    assert.doesNotThrow(() => {
      validatePluginVersions({ manifest: version, marketplace: version });
    }, version);
  }
});

await test("plugin version validation rejects invalid format, date, sequence, and parity", () => {
  for (const version of [
    "0999.1.1-1",
    "2026.01.2-1",
    "2026.12.01-1",
    "2026.11.27.01",
    "2026.11.27",
    "2026.11.27-01",
    "2026.11.27-1.2",
    "2026.11.27-0"
  ]) {
    assert.throws(
      () => {
        validatePluginVersions({ manifest: version, marketplace: version });
      },
      /format/u,
      version
    );
  }
  for (const version of [
    "2100.2.29-1",
    "2026.2.29-1",
    "2026.4.31-1",
    "2026.13.1-1"
  ]) {
    assert.throws(
      () => {
        validatePluginVersions({ manifest: version, marketplace: version });
      },
      /valid date/u,
      version
    );
  }
  assert.throws(() => {
    validatePluginVersions({
      manifest: "2026.11.27-1",
      marketplace: "2026.11.27-2"
    });
  }, /must match/u);
});

await test("plugin releases advance by calendar date and then daily sequence", () => {
  for (const [previous, version] of [
    ["2026.9.9-9", "2026.9.9-10"],
    ["2026.9.9-10", "2026.9.10-1"],
    ["2026.9.30-10", "2026.10.1-1"],
    ["2026.12.1-9007199254740992", "2026.12.1-9007199254740993"]
  ] as const) {
    const current = { manifest: version, marketplace: version };
    assert.doesNotThrow(() => {
      validatePluginVersions(current, previous);
    });
    assert.throws(() => {
      validatePluginVersions(current, version);
    }, /newer/u);
    assert.throws(() => {
      validatePluginVersions(
        { manifest: previous, marketplace: previous },
        version
      );
    }, /newer/u);
  }
});
