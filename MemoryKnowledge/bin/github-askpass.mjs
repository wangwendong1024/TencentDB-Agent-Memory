#!/usr/bin/env node

import { readFileSync } from "node:fs";

const prompt = process.argv.slice(2).join(" ");
const urlMatch = prompt.match(/https?:\/\/[^'"\s]+/i);

if (!urlMatch) process.exit(1);

let parsedUrl;
try {
  parsedUrl = new URL(urlMatch[0]);
} catch {
  process.exit(1);
}

// A provider credential must never fall back to a deployment-wide token.
if (process.env.KNOWLEDGE_PROVIDER_HTTPS_HOST) {
  if (parsedUrl.protocol !== "https:" || parsedUrl.host !== process.env.KNOWLEDGE_PROVIDER_HTTPS_HOST) {
    process.exit(1);
  }
  const value = prompt.startsWith("Username for ") ? process.env.KNOWLEDGE_PROVIDER_HTTPS_USER
    : prompt.startsWith("Password for ") ? process.env.KNOWLEDGE_PROVIDER_HTTPS_PASSWORD
    : undefined;
  if (!value) process.exit(1);
  process.stdout.write(value + "\n");
  process.exit(0);
}

const genericHost = process.env.KNOWLEDGE_GIT_HTTP_AUTH_HOST?.trim().toLowerCase();
let username;
let tokenFile;

// Generic private HTTP(S) auth is scoped to an exact configured host[:port].
// Never return its credential for an arbitrary host supplied through repo_url.
if (genericHost && parsedUrl.host.toLowerCase() === genericHost) {
  username = process.env.KNOWLEDGE_GIT_HTTP_USERNAME || "oauth2";
  tokenFile = process.env.KNOWLEDGE_GIT_HTTP_TOKEN_FILE;
} else if (parsedUrl.protocol === "https:" && parsedUrl.hostname.toLowerCase() === "github.com") {
  username = process.env.KNOWLEDGE_GITHUB_USERNAME || "x-access-token";
  tokenFile = process.env.KNOWLEDGE_GITHUB_TOKEN_FILE;
} else {
  process.exit(1);
}

if (prompt.startsWith("Username for ")) {
  process.stdout.write(`${username}\n`);
  process.exit(0);
}

if (prompt.startsWith("Password for ")) {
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
