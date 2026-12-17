import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  configureGitTokenAuthentication,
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
      "Git token authentication is configured but unavailable",
    );
  });
});

describe("configureGitTokenAuthentication", () => {
  it("configures generic HTTP auth only when token file and exact host are both present", () => {
    const { root } = tempFixture();
    const env: NodeJS.ProcessEnv = {
      KNOWLEDGE_GIT_HTTP_TOKEN_FILE: "github-token",
      KNOWLEDGE_GIT_HTTP_AUTH_HOST: "git.internal.example:18085",
      KNOWLEDGE_GITHUB_ASKPASS_FILE: "github-askpass.mjs",
    };

    expect(configureGitTokenAuthentication(env, root)).toBe(true);
    expect(env.KNOWLEDGE_GIT_HTTP_TOKEN_FILE).toBe(join(root, "github-token"));
    expect(env.KNOWLEDGE_GIT_HTTP_AUTH_HOST).toBe("git.internal.example:18085");
    expect(env.KNOWLEDGE_GIT_HTTP_USERNAME).toBe("oauth2");
  });

  it("rejects incomplete or path-bearing generic auth scopes", () => {
    const { root } = tempFixture();
    expect(() => configureGitTokenAuthentication({
      KNOWLEDGE_GIT_HTTP_TOKEN_FILE: "github-token",
    }, root)).toThrow("requires both");
    expect(() => configureGitTokenAuthentication({
      KNOWLEDGE_GIT_HTTP_TOKEN_FILE: "github-token",
      KNOWLEDGE_GIT_HTTP_AUTH_HOST: "git.internal.example/group",
      KNOWLEDGE_GITHUB_ASKPASS_FILE: "github-askpass.mjs",
    }, root)).toThrow("must be an exact host or host:port");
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

  it("adds a credential-free Git-only HTTP proxy and rejects unsafe proxy URLs", () => {
    expect(gitHttpConfigFromEnv({
      KNOWLEDGE_GIT_HTTP_PROXY: "http://host.docker.internal:18085",
    })).toEqual([
      "http.version=HTTP/1.1",
      "http.proxy=http://host.docker.internal:18085",
    ]);
    expect(() => gitHttpConfigFromEnv({
      KNOWLEDGE_GIT_HTTP_PROXY: "http://user:secret@proxy.example:7897",
    })).toThrow("must not contain credentials");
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

  it("restricts per-repository credentials to the exact HTTPS host", () => {
    const env = {
      ...process.env,
      KNOWLEDGE_PROVIDER_HTTPS_HOST: "repo.example:8443",
      KNOWLEDGE_PROVIDER_HTTPS_USER: "test-user",
      KNOWLEDGE_PROVIDER_HTTPS_PASSWORD: "test-only",
    };
    for (const url of ["https://repo.example:8443", "http://repo.example:8443", "https://repo.example", "https://github.com"]) {
      const answer = spawnSync(process.execPath, [helper, "Password for '" + url + "': "], { env, encoding: "utf8" });
      expect(answer.stdout).toBe(url === "https://repo.example:8443" ? "test-only\n" : "");
    }
  });

  it("returns generic credentials only for the exact configured HTTP host and port", () => {
    const { tokenFile } = tempFixture();
    const env = {
      ...process.env,
      KNOWLEDGE_GIT_HTTP_TOKEN_FILE: tokenFile,
      KNOWLEDGE_GIT_HTTP_AUTH_HOST: "git.internal.example:18085",
      KNOWLEDGE_GIT_HTTP_USERNAME: "oauth2",
    };

    const username = spawnSync(
      process.execPath,
      [helper, "Username for 'http://git.internal.example:18085': "],
      { env, encoding: "utf8" },
    );
    const password = spawnSync(
      process.execPath,
      [helper, "Password for 'http://oauth2@git.internal.example:18085': "],
      { env, encoding: "utf8" },
    );
    const wrongPort = spawnSync(
      process.execPath,
      [helper, "Password for 'http://git.internal.example:18086': "],
      { env, encoding: "utf8" },
    );

    expect(username.status).toBe(0);
    expect(username.stdout).toBe("oauth2\n");
    expect(password.status).toBe(0);
    expect(password.stdout).toBe("test-token\n");
    expect(wrongPort.status).not.toBe(0);
    expect(wrongPort.stdout).toBe("");
  });
});

describe("GitSourceFetcher validation", () => {
  it("supports HTTP(S) and SSH while rejecting unsupported transports and embedded credentials", () => {
    const fetcher = new GitSourceFetcher({ ssrfCheck: true });

    expect(() => fetcher.validate("https://github.com/owner/private-repo.git")).not.toThrow();
    expect(() => fetcher.validate("http://git.example.com/owner/repo.git")).not.toThrow();
    expect(() => fetcher.validate("git@github.com:owner/repo.git")).not.toThrow();
    expect(() => fetcher.validate("ssh://git@github.com:2222/owner/repo.git")).not.toThrow();
    expect(() => fetcher.validate("git@127.0.0.1:owner/repo.git")).toThrow("private/loopback");
    expect(() => fetcher.validate("ssh://git@[::1]/owner/repo.git")).toThrow("private/loopback");
    expect(() => fetcher.validate("ftp://git.example.com/owner/repo.git")).toThrow(
      "repo_url must use HTTP(S)",
    );
    expect(() => fetcher.validate("http://user:secret@git.example.com/owner/repo.git")).toThrow(
      "repo_url must not contain embedded credentials",
    );
  });

  it("keeps private and loopback HTTP targets blocked unless SSRF checks are explicitly disabled", () => {
    const protectedFetcher = new GitSourceFetcher({ ssrfCheck: true });
    const trustedNetworkFetcher = new GitSourceFetcher({ ssrfCheck: false });

    expect(() => protectedFetcher.validate("http://192.168.2.166/owner/repo.git")).toThrow(
      "repo_url must not point to private/loopback address",
    );
    expect(() => protectedFetcher.validate("http://localhost/owner/repo.git")).toThrow(
      "repo_url must not point to private/loopback address",
    );
    expect(() =>
      trustedNetworkFetcher.validate("http://192.168.2.166/owner/repo.git"),
    ).not.toThrow();
  });
});
