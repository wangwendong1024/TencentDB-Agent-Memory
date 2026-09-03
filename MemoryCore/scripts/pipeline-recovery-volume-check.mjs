#!/usr/bin/env node

/** Verify every SQLite database in the offline Core volume before backup/restore. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

if (process.env.PIPELINE_RECOVERY_OFFLINE !== "1") {
  throw new Error("refusing volume verification without PIPELINE_RECOVERY_OFFLINE=1");
}

const dataDir = process.env.TDAI_DATA_DIR || "/data/tdai-memory";
const databases = [];

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function visit(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`refusing symlink inside Core volume: ${entryPath}`);
    }
    if (entry.isDirectory()) visit(entryPath);
    else if (entry.isFile() && entry.name.endsWith(".db")) databases.push(entryPath);
  }
}

visit(dataDir);
if (databases.length === 0) throw new Error(`no SQLite databases found under ${dataDir}`);
databases.sort();

const verified = [];
for (const databasePath of databases) {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const rows = db.prepare("PRAGMA quick_check").all();
    if (rows.length !== 1 || String(rows[0]?.quick_check || "").toLowerCase() !== "ok") {
      throw new Error(`SQLite quick_check failed: ${databasePath}`);
    }
  } finally {
    db.close();
  }
  const stat = fs.statSync(databasePath);
  verified.push({
    path: path.relative(dataDir, databasePath),
    bytes: stat.size,
    sha256: await sha256File(databasePath),
  });
}

console.log(JSON.stringify({ dataDir, databaseCount: verified.length, databases: verified }));
