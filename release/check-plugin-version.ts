import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { z } from "zod";

const manifest = z.looseObject({
  name: z.literal("codex-app-server"),
  version: z.unknown()
});
const marketplace = z
  .object({ plugins: z.tuple([manifest]) })
  .transform(({ plugins: [plugin] }) => plugin);

const parseVersion = (file: string, version: unknown) => {
  const match =
    typeof version === "string"
      ? /^(?<year>[1-9]\d{3})\.(?<month>[1-9]\d?)\.(?<day>[1-9]\d?)-(?<sequence>[1-9]\d*)$/u.exec(
          version
        )
      : null;
  if (!match?.groups) {
    throw new Error(
      `${file} plugin version must use yyyy.M.d-seq format with a positive daily sequence and no leading zeros.`
    );
  }
  const year = Number(match.groups.year);
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`${file} plugin version must contain a valid date.`);
  }
  return { date: date.getTime(), sequence: BigInt(match.groups.sequence) };
};

/**
 * Require matching calendar versions newer than the previous release, if supplied.
 */
export const validatePluginVersions = (
  versions: Readonly<Record<string, unknown>>,
  previousVersion?: string
) => {
  const previous =
    previousVersion === undefined
      ? undefined
      : parseVersion("Previous", previousVersion);
  for (const [file, version] of Object.entries(versions)) {
    const current = parseVersion(file, version);
    if (
      previous &&
      (current.date < previous.date ||
        (current.date === previous.date &&
          current.sequence <= previous.sequence))
    ) {
      throw new Error(
        `${file} plugin version must be newer than ${previousVersion}.`
      );
    }
  }
  if (new Set(Object.values(versions)).size !== 1) {
    throw new Error(
      "Host manifest and marketplace plugin versions must match."
    );
  }
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    validatePluginVersions(
      Object.fromEntries(
        Object.entries({
          "plugin.json": manifest,
          ".claude-plugin/plugin.json": manifest,
          ".claude-plugin/marketplace.json": marketplace,
          ".agents/plugins/marketplace.json": marketplace
        }).map(([file, schema]) => [
          file,
          schema.parse(
            JSON.parse(
              readFileSync(new URL(`../${file}`, import.meta.url), "utf-8")
            )
          ).version
        ])
      ),
      process.argv[2]
    );
    process.stdout.write(
      "Host manifest and marketplace plugin versions match the yyyy.M.d-seq format.\n"
    );
  } catch (error) {
    process.stderr.write(
      `Plugin version validation failed: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}
