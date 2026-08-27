import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dir, "..");
const textExtensions = new Set([
  ".json",
  ".md",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
]);
const ignoredNames = new Set([".eslintcache", "dist", "node_modules"]);

async function collectTextFiles(relativeRoot: string): Promise<string[]> {
  const files: string[] = [];

  async function visit(relativePath: string): Promise<void> {
    const entries = await readdir(path.join(repositoryRoot, relativePath), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (ignoredNames.has(entry.name) || entry.name.endsWith(".tsbuildinfo")) {
        continue;
      }
      const child = path.join(relativePath, entry.name);
      if (entry.isDirectory()) {
        await visit(child);
      } else if (textExtensions.has(path.extname(entry.name))) {
        files.push(child);
      }
    }
  }

  await visit(relativeRoot);
  return files.sort();
}

async function read(relativePath: string): Promise<string> {
  return Bun.file(path.join(repositoryRoot, relativePath)).text();
}

const productTerms = [
  new RegExp(["agent", "[-_ ]?", "flight"].join(""), "i"),
  new RegExp(["x", "code"].join(""), "i"),
];
const forbiddenPackageName = ["@intx/", "agent-flight-extension"].join("");
const forbiddenRelativeBoundary = ["extensions/", "agent-flight"].join("");

describe("runtime extension containment", () => {
  test("core packages, docs, and default applications are product-pure", async () => {
    const roots = ["packages", "apps/hub", "apps/sidecar", "docs"];
    const violations: string[] = [];

    for (const root of roots) {
      for (const file of await collectTextFiles(root)) {
        const contents = await read(file);
        if (productTerms.some((term) => term.test(contents))) {
          violations.push(file);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("core dependency direction never points at the product extension", async () => {
    const roots = ["packages", "apps/hub", "apps/sidecar"];
    const violations: string[] = [];

    for (const root of roots) {
      for (const file of await collectTextFiles(root)) {
        const contents = await read(file);
        if (
          contents.includes(forbiddenPackageName) ||
          contents.includes(forbiddenRelativeBoundary)
        ) {
          violations.push(file);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("default hosts contain no product modules or enrollment surface", async () => {
    const hostFiles = [
      ...(await collectTextFiles("apps/hub")),
      ...(await collectTextFiles("apps/sidecar")),
    ];
    const productNamedFiles = hostFiles.filter((file) =>
      productTerms.some((term) => term.test(path.basename(file))),
    );
    const environmentExample = await read(".env.sidecar.example");

    expect(productNamedFiles).toEqual([]);
    expect(productTerms.some((term) => term.test(environmentExample))).toBe(
      false,
    );
  });

  test("the generic core seam stays deliberately small", async () => {
    const budgets = new Map([
      ["packages/types/src/runtime-extensions.ts", 120],
      ["packages/types/src/runtime-capabilities.ts", 100],
      ["packages/harness/src/runtime-capabilities.ts", 60],
    ]);

    for (const [file, maximumLines] of budgets) {
      const lineCount = (await read(file)).split("\n").length;
      expect(
        lineCount,
        `${file} exceeded its core growth budget`,
      ).toBeLessThanOrEqual(maximumLines);
    }
  });

  test("the product boundary owns its contracts, host, policy, docs, and vectors", async () => {
    const required = [
      "extensions/agent-flight/src/xcode-execution.ts",
      "extensions/agent-flight/src/xcode-execution-auth.ts",
      "extensions/agent-flight/src/xcode-extension-process.ts",
      "extensions/agent-flight/src/xcode-extension-enrollment.ts",
      "extensions/agent-flight/src/xcode-command-plan.ts",
      "extensions/agent-flight/src/xcode-command-executor.ts",
      "extensions/agent-flight/src/xcode-artifact-store.ts",
      "extensions/agent-flight/docs/XCODE_EXECUTION_EXTENSION.md",
      "extensions/agent-flight/conformance/xcode-execution/v1/manifest.json",
    ];

    for (const file of required) {
      expect(
        await Bun.file(path.join(repositoryRoot, file)).exists(),
        file,
      ).toBe(true);
    }
  });
});
