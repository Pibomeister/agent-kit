import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
export interface ObservationOracle {
  version: 3;
  expected: Record<string, string>;
  readbacks: Record<string, string>;
  baseline?: string;
}

/** Only read regular files inside the exact Git export. Candidate process output never enters this verdict. */
export function readbackReport(tree: string, oracle: ObservationOracle, reproduction?: string) {
  const root = realpathSync(tree);
  const values = new Map<string, string>();
  for (const [id, path] of Object.entries(oracle.readbacks)) {
    if (isAbsolute(path)) continue;
    const file = resolve(root, path);
    if (!file.startsWith(root + sep)) continue;
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.size <= 1_048_576 && realpathSync(file) === file)
        values.set(id, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)));
    } catch {
      continue;
    }
  }
  return verdict(values, oracle, reproduction);
}

function verdict(values: Map<string, string>, oracle: ObservationOracle, reproduction?: string) {
  return Buffer.from(
    JSON.stringify(
      Object.entries(oracle.expected).map(([id, expected]) => {
        const measured = values.get(id);
        let status = "skipped";
        if (measured !== undefined) {
          if (id === reproduction)
            status = measured === oracle.baseline ? "failed" : measured === expected ? "passed" : "skipped";
          else status = measured === expected ? "passed" : "failed";
        }
        return { id, status };
      }),
    ),
  );
}
