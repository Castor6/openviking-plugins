import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildMemoryContext,
  estimateTokens,
  resolveItemContent,
  truncateContent,
} from "../scripts/auto-recall.mjs";

test("truncateContent caps oversized text cleanly without splitting surrogate pairs", () => {
  assert.equal(truncateContent("  short text  ", 50), "short text");
  assert.equal(truncateContent("a".repeat(60), 50), "a".repeat(50) + "...");

  const withEmoji = "a".repeat(49) + "💡rest";
  const truncated = truncateContent(withEmoji, 50);
  assert.equal(truncated, "a".repeat(49) + "...");
  assert.equal(truncated.isWellFormed(), true);
});

test("resolveItemContent prefers abstract over full leaf content by default", async () => {
  let readCalls = 0;
  const readFn = async () => {
    readCalls += 1;
    return "X".repeat(100_000);
  };

  const content = await resolveItemContent(
    {
      uri: "viking://user/default/memories/note.md",
      level: 2,
      category: "preferences",
      abstract: "User prefers concise TypeScript examples.",
    },
    { recallPreferAbstract: true, recallMaxContentChars: 500 },
    readFn,
  );

  assert.equal(readCalls, 0);
  assert.equal(content, "User prefers concise TypeScript examples.");
});

test("resolveItemContent fetches and caps leaf content when preferAbstract is false or abstract is missing", async () => {
  const hugeBody = "L".repeat(200_000);
  const readFn = async () => hugeBody;

  const explicitFull = await resolveItemContent(
    {
      uri: "viking://user/default/memories/huge.md",
      level: 2,
      abstract: "Short summary",
    },
    { recallPreferAbstract: false, recallMaxContentChars: 500 },
    readFn,
  );
  assert.equal(explicitFull, "L".repeat(500) + "...");

  const missingAbstract = await resolveItemContent(
    {
      uri: "viking://user/default/memories/no-abstract.md",
      level: 2,
      abstract: "",
    },
    { recallPreferAbstract: true, recallMaxContentChars: 120 },
    readFn,
  );
  assert.equal(missingAbstract, "L".repeat(120) + "...");
});

test("buildMemoryContext enforces recallTokenBudget across multiple memories", async () => {
  const items = Array.from({ length: 10 }, (_, idx) => ({
    uri: `viking://user/default/memories/m${idx}.md`,
    level: 2,
    category: "memory",
    abstract: `Item ${idx}: ` + "w".repeat(400),
  }));

  const context = await buildMemoryContext(
    items,
    {
      recallPreferAbstract: true,
      recallMaxContentChars: 500,
      recallTokenBudget: 350,
    },
    async () => "unused",
  );

  assert.ok(context.startsWith("<relevant-memories>\n"));
  assert.ok(context.endsWith("\n</relevant-memories>"));
  assert.ok(estimateTokens(context) <= 350);
  assert.ok(context.includes("Item 0:"));
  assert.ok(!context.includes("Item 9:"));
});

test("auto-recall hook script caps huge leaf memory injections end-to-end", async () => {
  let contentReadCount = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (url.pathname === "/api/v1/system/status") {
      res.end(JSON.stringify({ result: { user: "default" } }));
      return;
    }
    if (url.pathname === "/api/v1/fs/ls") {
      res.end(JSON.stringify({ result: [{ name: "default", isDir: true }] }));
      return;
    }
    if (url.pathname === "/api/v1/search/find") {
      res.end(
        JSON.stringify({
          result: {
            memories: [
              {
                uri: "viking://user/default/memories/huge-leaf.md",
                level: 2,
                score: 0.95,
                category: "events",
                abstract: "Compact summary of deployment architecture",
              },
            ],
          },
        }),
      );
      return;
    }
    if (url.pathname === "/api/v1/content/read") {
      contentReadCount += 1;
      res.end(JSON.stringify({ result: "Z".repeat(300_000) }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = mkdtempSync(join(tmpdir(), "openviking-recall-e2e-"));

  try {
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        mode: "remote",
        baseUrl: `http://127.0.0.1:${port}`,
        recallLimit: 3,
        recallMaxContentChars: 500,
        recallTokenBudget: 2000,
      }),
    );

    const run = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["scripts/auto-recall.mjs"], {
        cwd: process.cwd(),
        env: { ...process.env, OPENVIKING_CC_CONFIG_FILE: configPath },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(JSON.stringify({ prompt: "How is deployment architecture configured?" }));
    });

    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout.trim());
    assert.equal(parsed.decision, "approve");
    const ctxText = parsed.hookSpecificOutput?.additionalContext || "";
    assert.ok(ctxText.includes("Compact summary of deployment architecture"));
    assert.ok(ctxText.length < 1000);
    assert.equal(contentReadCount, 0);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
