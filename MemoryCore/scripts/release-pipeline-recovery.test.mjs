import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./release-pipeline-recovery.mjs", import.meta.url));

function run(dataDir, port, maxSessions = 1, releaseId = "release-test-operation") {
  return new Promise((resolve, reject) => {
    const args = [scriptPath, "--max-sessions", String(maxSessions)];
    if (typeof releaseId === "string") args.push("--release-id", releaseId);
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        TDAI_DATA_DIR: dataDir,
        TDAI_GATEWAY_PORT: String(port),
        TDAI_GATEWAY_API_KEY: "test-key",
        TDAI_INSTANCE_ID: "default",
        PIPELINE_RECOVERY_RELEASE_TIMEOUT_MS: "5000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function assertMode0600(filePath) {
  if (process.platform !== "win32") {
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
  }
}

test("failed release keeps a mode-0600 pending id and retry reuses it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-release-"));
  const requests = [];
  let attempt = 0;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      attempt++;
      response.setHeader("content-type", "application/json");
      if (attempt === 1) {
        response.statusCode = 503;
        response.end(JSON.stringify({ code: 503, message: "retry" }));
        return;
      }
      response.end(JSON.stringify({
        code: 0,
        message: "ok",
        request_id: `request-${attempt}`,
        data: {
          release_id: body.release_id,
          released: 1,
          approved_max_sessions: body.max_sessions,
        },
      }));
    });
  });
  const port = await listen(server);

  try {
    const first = await run(dir, port, 1);
    assert.notEqual(first.status, 0);
    assert.match(first.stderr, /recovery release failed/);

    const pendingPath = join(dir, ".metadata", "pipeline-recovery.release.pending.json");
    assert.equal(existsSync(pendingPath), true);
    assertMode0600(pendingPath);
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    assert.equal(requests[0].release_id, pending.release_id);

    const second = await run(dir, port, 1);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].release_id, pending.release_id);
    assert.equal(existsSync(pendingPath), false);

    const result = JSON.parse(second.stdout);
    assert.equal(result.releaseId, pending.release_id);
    assert.equal(result.receiptReused, false);
    assert.equal(existsSync(result.receiptPath), true);
    assertMode0600(result.receiptPath);
    const receipt = JSON.parse(readFileSync(result.receiptPath, "utf8"));
    assert.equal(receipt.release_id, pending.release_id);
    assert.equal(receipt.requested_max_sessions, 1);
    assert.equal(receipt.released, 1);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a completed receipt finalizes a leftover pending marker without another request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-release-receipt-"));
  const metadataDir = join(dir, ".metadata");
  const pendingPath = join(metadataDir, "pipeline-recovery.release.pending.json");
  const releaseId = "release-existing-receipt";
  const receiptPath = join(metadataDir, `pipeline-recovery.release.receipt.${releaseId}.json`);
  mkdirSync(dirname(pendingPath), { recursive: true });
  writeFileSync(pendingPath, JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T00:00:00.000Z",
    release_id: releaseId,
    max_sessions: 1,
  }), { encoding: "utf8", mode: 0o600 });
  writeFileSync(receiptPath, JSON.stringify({
    schemaVersion: 1,
    completedAt: "2026-09-03T00:00:01.000Z",
    release_id: releaseId,
    requested_max_sessions: 1,
    released: 1,
    approved_max_sessions: 1,
    request_id: "request-existing",
  }), { encoding: "utf8", mode: 0o600 });

  let requestCount = 0;
  const server = createServer((_request, response) => {
    requestCount++;
    response.statusCode = 500;
    response.end();
  });
  const port = await listen(server);
  try {
    const result = await run(dir, port, 1, releaseId);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requestCount, 0);
    assert.equal(existsSync(pendingPath), false);
    assert.equal(JSON.parse(result.stdout).receiptReused, true);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release id is mandatory before any pending file or request is created", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-release-no-id-"));
  try {
    const result = await run(dir, 1, 1, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--release-id is required/);
    assert.equal(
      existsSync(join(dir, ".metadata", "pipeline-recovery.release.pending.json")),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an oversized success response is rejected and leaves the pending operation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-release-oversized-"));
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        code: 0,
        request_id: "request-oversized",
        data: {
          release_id: body.release_id,
          released: 2,
          approved_max_sessions: body.max_sessions,
        },
      }));
    });
  });
  const port = await listen(server);
  try {
    const result = await run(dir, port, 1);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /malformed or mismatched success response/);
    const pendingPath = join(dir, ".metadata", "pipeline-recovery.release.pending.json");
    assert.equal(existsSync(pendingPath), true);
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    const receiptPath = join(
      dir,
      ".metadata",
      `pipeline-recovery.release.receipt.${pending.release_id}.json`,
    );
    assert.equal(existsSync(receiptPath), false);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent helpers reuse one exclusive pending id and both finish safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-release-concurrent-"));
  const requests = [];
  const waitingResponses = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      waitingResponses.push({ body, response });
      if (waitingResponses.length !== 2) return;
      for (const [index, waiting] of waitingResponses.entries()) {
        waiting.response.setHeader("content-type", "application/json");
        waiting.response.end(JSON.stringify({
          code: 0,
          message: "ok",
          request_id: `request-concurrent-${index}`,
          data: {
            release_id: waiting.body.release_id,
            released: 1,
            approved_max_sessions: waiting.body.max_sessions,
          },
        }));
      }
    });
  });
  const port = await listen(server);

  try {
    const [first, second] = await Promise.all([
      run(dir, port, 1),
      run(dir, port, 1),
    ]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(requests.length, 2);
    assert.equal(new Set(requests.map((body) => body.release_id)).size, 1);

    const firstResult = JSON.parse(first.stdout);
    const secondResult = JSON.parse(second.stdout);
    assert.equal(firstResult.releaseId, secondResult.releaseId);
    assert.equal(firstResult.receiptPath, secondResult.receiptPath);
    assert.equal(existsSync(firstResult.receiptPath), true);
    assert.equal(
      existsSync(join(dir, ".metadata", "pipeline-recovery.release.pending.json")),
      false,
    );
    assert.deepEqual(
      [firstResult.receiptReused, secondResult.receiptReused].sort(),
      [false, true],
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a late second invocation with the same explicit id reuses receipt without a second approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-release-late-"));
  const releaseId = "release-late-operation";
  let requestCount = 0;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requestCount++;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        code: 0,
        message: "ok",
        request_id: `request-late-${requestCount}`,
        data: {
          release_id: body.release_id,
          released: 1,
          approved_max_sessions: body.max_sessions,
        },
      }));
    });
  });
  const port = await listen(server);
  try {
    const first = await run(dir, port, 1, releaseId);
    assert.equal(first.status, 0, first.stderr);
    const second = await run(dir, port, 1, releaseId);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(requestCount, 1);
    assert.equal(JSON.parse(second.stdout).releaseId, releaseId);
    assert.equal(JSON.parse(second.stdout).receiptReused, true);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
