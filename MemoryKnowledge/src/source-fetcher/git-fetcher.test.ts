import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  configureGitHubTokenAuthentication,
  gitHttpConfigFromEnv,
  GitSourceFetcher,
} from "./git-fetcher.js";

const tempDirs: string[] = [];

function tempFixture(): { root: string; tokenFile: string; askPassFile: string } {
  const root = mkdtempSync(join(tmpdir(), "knowledge-github-auth-"));
  tempDirs.push(root);

  const tokenFile = join(root, "github-token");
  const askPassFile = join(root, "github-askpass.mjs");
  writeFileSync(tokenFile, "test-token\n", { mode: 0o600 });
  writeFileSync(askPassFile, "#!/usr/bin/env node\n", { mode: 0o700 });
  chmodSync(askPassFile, 0o700);
  return { root, tokenFile, askPassFile };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("configureGitHubTokenAuthentication", () => {
  it("does nothing when no token file is configured", () => {
    const env: NodeJS.ProcessEnv = {};

    expect(configureGitHubTokenAuthentication(env)).toBe(false);
    expect(env.GIT_ASKPASS).toBeUndefined();
  });

  it("configures non-interactive AskPass with absolute secret paths", () => {
    const { root } = tempFixture();
    const env: NodeJS.ProcessEnv = {
      KNOWLEDGE_GITHUB_TOKEN_FILE: "github-token",
      KNOWLEDGE_GITHUB_ASKPASS_FILE: "github-askpass.mjs",
    };

    expect(configureGitHubTokenAuthentication(env, root)).toBe(true);
    expect(env.KNOWLEDGE_GITHUB_TOKEN_FILE).toBe(join(root, "github-token"));
    expect(env.GIT_ASKPASS).toBe(join(root, "github-askpass.mjs"));
    expect(env.KNOWLEDGE_GITHUB_USERNAME).toBe("x-access-token");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.LC_ALL).toBe("C");
  });

  it("fails fast when the configured token file is unavailable", () => {
    const { root, askPassFile } = tempFixture();
    const env: NodeJS.ProcessEnv = {
      KNOWLEDGE_GITHUB_TOKEN_FILE: "missing-token",
      KNOWLEDGE_GITHUB_ASKPASS_FILE: askPassFile,
    };

    expect(() => configureGitHubTokenAuthentication(env, root)).toThrow(
      "GitHub token authentication is configured but unavailable",
    );
  });
});

describe("gitHttpConfigFromEnv", () => {
  it("forces HTTP/1.1 by default without disabling HTTPS or TLS verification", () => {
    expect(gitHttpConfigFromEnv({})).toEqual(["http.version=HTTP/1.1"]);
  });

  it("supports explicit HTTP/2 and Git/cURL automatic negotiation", () => {
    expect(gitHttpConfigFromEnv({ KNOWLEDGE_GIT_HTTP_VERSION: "HTTP/2" })).toEqual([
      "http.version=HTTP/2",
    ]);
    expect(gitHttpConfigFromEnv({ KNOWLEDGE_GIT_HTTP_VERSION: "auto" })).toEqual([]);
  });

  it("fails fast for unsupported protocol values", () => {
    expect(() => gitHttpConfigFromEnv({ KNOWLEDGE_GIT_HTTP_VERSION: "HTTP/3" })).toThrow(
      "KNOWLEDGE_GIT_HTTP_VERSION must be HTTP/1.1, HTTP/2, or auto",
    );
  });
});

describe("github AskPass helper", () => {
  const helper = join(process.cwd(), "bin", "github-askpass.mjs");

  it("returns credentials only for github.com prompts", () => {
    const { tokenFile } = tempFixture();
    const env = {
      ...process.env,
      KNOWLEDGE_GITHUB_TOKEN_FILE: tokenFile,
      KNOWLEDGE_GITHUB_USERNAME: "x-access-token",
    };

    const username = spawnSync(process.execPath, [helper, "Username for 'https://github.com': "], {
      env,
      encoding: "utf8",
    });
    const password = spawnSync(
      process.execPath,
      [helper, "Password for 'https://x-access-token@github.com': "],
      { env, encoding: "utf8" },
    );
    const untrusted = spawnSync(process.execPath, [helper, "Password for 'https://evil.example': "], {
      env,
      encoding: "utf8",
    });

    expect(username.status).toBe(0);
    expect(username.stdout).toBe("x-access-token\n");
    expect(password.status).toBe(0);
    expect(password.stdout).toBe("test-token\n");
    expect(untrusted.status).not.toBe(0);
    expect(untrusted.stdout).toBe("");
  });
});

describe("GitSourceFetcher validation", () => {
  it("accepts GitHub HTTPS URLs and still rejects HTTP or SSH", () => {
    const fetcher = new GitSourceFetcher({ ssrfCheck: true });

    expect(() => fetcher.validate("https://github.com/owner/private-repo.git")).not.toThrow();
    expect(() => fetcher.validate("http://github.com/owner/repo.git")).toThrow(
      "only HTTPS repositories are supported",
    );
    expect(() => fetcher.validate("git@github.com:owner/repo.git")).toThrow(
      "only HTTPS repositories are supported",
    );
  });
});
