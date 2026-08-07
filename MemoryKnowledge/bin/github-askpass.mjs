#!/usr/bin/env node

import { readFileSync } from "node:fs";

const prompt = process.argv.slice(2).join(" ");
const urlMatch = prompt.match(/https:\/\/[^'"\s]+/i);

if (!urlMatch) process.exit(1);

let hostname = "";
try {
  hostname = new URL(urlMatch[0]).hostname.toLowerCase();
} catch {
  process.exit(1);
}

// This helper is intentionally scoped to github.com. Never return credentials
// for arbitrary repository hosts supplied through repo_url.
if (hostname !== "github.com") process.exit(1);

if (prompt.startsWith("Username for ")) {
  process.stdout.write(`${process.env.KNOWLEDGE_GITHUB_USERNAME || "x-access-token"}\n`);
  process.exit(0);
}

if (prompt.startsWith("Password for ")) {
  const tokenFile = process.env.KNOWLEDGE_GITHUB_TOKEN_FILE;
  if (!tokenFile) process.exit(1);

  try {
    const token = readFileSync(tokenFile, "utf8").trim();
    if (!token) process.exit(1);
    process.stdout.write(`${token}\n`);
    process.exit(0);
  } catch {
    process.exit(1);
  }
}

process.exit(1);
