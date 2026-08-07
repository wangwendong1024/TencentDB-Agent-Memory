/**
 * GitSourceFetcher — 基于 simple-git 的源码拉取实现。
 *
 * simple-git 内部用 child_process.spawn + args 数组，不走 shell，从原理上消除 shell 注入。
 *
 * 安全防护（002 §4-5）：
 *   - R1 git hooks：clone/fetch 本就不拉取远端 .git/hooks（hooks 为本地态），故不额外
 *     配置 core.hooksPath（加固版 git 会拒绝该配置，需 allowUnsafeHooksPath）。
 *   - R2 SSRF：只允许 HTTP(S) + 内网/环回地址黑名单（对齐项目 security_rules）。
 *   - R3 私有 HTTP(S) Git：凭据只从 root-only token 文件读取，并由 host-scoped
 *     AskPass 在 git 子进程请求已配置的精确 host 时提供；token 不进入 repo URL、
 *     命令参数或日志。github.com 的既有专用配置保持兼容。
 *   - R4 代理兼容：HTTP(S) 拉取默认强制 Git/cURL 使用 HTTP/1.1；可为 Git 子进程
 *     单独配置无凭据 HTTP proxy，不影响 Memory Hub 的内部 HTTP 调用。
 *   - Bug 修复（方案 A）：增量 sync 的 git clean 排除 .codegraph/，避免删掉 codegraph 索引库。
 */

import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";
import simpleGit, { CleanOptions, ResetMode } from "simple-git";
import type { ISourceFetcher, FetchResult, SourceType } from "./types.js";

/**
 * 内网 / 环回 / link-local 地址黑名单（标准网段）：
 *   - 10. / 172.16-31. / 192.168.  → RFC1918 私有网段
 *   - 169.254.                     → link-local（含云元数据 169.254.169.254）
 *   - 127. / 0. / localhost / ::1  → 环回
 *   - fe80:                        → IPv6 link-local
 *
 * 该黑名单可通过环境变量 KNOWLEDGE_SSRF_CHECK=off 关闭（见 GitSourceFetcher 构造）。
 */
const PRIVATE_ADDR_RE =
  /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|169\.254\.|127\.|0\.|localhost$|::1$|fe80:)/i;

/**
 * 读取 SSRF 私网黑名单开关。默认开启；
 * 当 KNOWLEDGE_SSRF_CHECK 为 off/false/0/no（大小写不敏感）时关闭。
 */
function ssrfCheckEnabledFromEnv(): boolean {
  const raw = process.env.KNOWLEDGE_SSRF_CHECK;
  if (raw == null || raw.trim() === "") return true;
  const v = raw.trim().toLowerCase();
  return !(v === "off" || v === "false" || v === "0" || v === "no");
}

export type GitHttpVersion = "HTTP/1.1" | "HTTP/2" | "auto";

/**
 * 生成 command-scoped Git HTTP 配置。
 *
 * 默认固定 HTTP/1.1，以兼容 Clash/Nginx HTTP CONNECT 代理后的 GitHub HTTPS
 * 链路。这里只控制 TLS 隧道里的 HTTP 协议版本，不会把 HTTPS 降级成明文 HTTP，
 * 也不会关闭证书校验。设为 auto 可恢复 Git/cURL 的自动协商。
 */
export function gitHttpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.KNOWLEDGE_GIT_HTTP_VERSION?.trim() || "HTTP/1.1";
  const config: string[] = [];
  if (raw.toLowerCase() !== "auto") {
    const version = raw.toUpperCase();
    if (version !== "HTTP/1.1" && version !== "HTTP/2") {
      throw new Error(
        "KNOWLEDGE_GIT_HTTP_VERSION must be HTTP/1.1, HTTP/2, or auto",
      );
    }
    config.push(`http.version=${version}`);
  }

  const proxy = env.KNOWLEDGE_GIT_HTTP_PROXY?.trim();
  if (proxy) {
    let parsed: URL;
    try {
      parsed = new URL(proxy);
    } catch {
      throw new Error("KNOWLEDGE_GIT_HTTP_PROXY must be a valid http:// URL");
    }
    if (parsed.protocol !== "http:" || parsed.username || parsed.password) {
      throw new Error(
        "KNOWLEDGE_GIT_HTTP_PROXY must use http:// and must not contain credentials",
      );
    }
    config.push(`http.proxy=${proxy}`);
  }

  return config;
}

/**
 * 为 git 子进程启用 GitHub HTTPS token 文件认证。
 *
 * 这里只向进程环境注入文件路径和 AskPass 路径，不读取、更不复制 token 真值。
 * AskPass 自身还会校验 prompt 中的 host，避免把 GitHub token 发给任意 HTTPS 仓库。
 */
export function configureGitTokenAuthentication(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): boolean {
  const configuredGitHubTokenFile = env.KNOWLEDGE_GITHUB_TOKEN_FILE?.trim();
  const configuredHttpTokenFile = env.KNOWLEDGE_GIT_HTTP_TOKEN_FILE?.trim();
  const configuredHttpAuthHost = env.KNOWLEDGE_GIT_HTTP_AUTH_HOST?.trim();

  if (!configuredGitHubTokenFile && !configuredHttpTokenFile && !configuredHttpAuthHost) {
    return false;
  }
  if (Boolean(configuredHttpTokenFile) !== Boolean(configuredHttpAuthHost)) {
    throw new Error(
      "generic Git HTTP authentication requires both KNOWLEDGE_GIT_HTTP_TOKEN_FILE and KNOWLEDGE_GIT_HTTP_AUTH_HOST",
    );
  }

  const askPassFile = resolve(
    cwd,
    env.KNOWLEDGE_GITHUB_ASKPASS_FILE?.trim() || "bin/github-askpass.mjs",
  );

  try {
    for (const configuredTokenFile of [configuredGitHubTokenFile, configuredHttpTokenFile]) {
      if (!configuredTokenFile) continue;
      const tokenFile = resolve(cwd, configuredTokenFile);
      const tokenStat = statSync(tokenFile);
      if (!tokenStat.isFile() || tokenStat.size === 0) {
        throw new Error("token file must be a non-empty regular file");
      }
      accessSync(tokenFile, constants.R_OK);
    }

    const askPassStat = statSync(askPassFile);
    if (!askPassStat.isFile()) {
      throw new Error("AskPass helper must be a regular file");
    }
    accessSync(askPassFile, constants.R_OK | constants.X_OK);
  } catch (cause) {
    throw new Error(
      `Git token authentication is configured but unavailable (askpass=${askPassFile})`,
      { cause },
    );
  }

  if (configuredGitHubTokenFile) {
    env.KNOWLEDGE_GITHUB_TOKEN_FILE = resolve(cwd, configuredGitHubTokenFile);
    env.KNOWLEDGE_GITHUB_USERNAME = env.KNOWLEDGE_GITHUB_USERNAME?.trim() || "x-access-token";
  }
  if (configuredHttpTokenFile && configuredHttpAuthHost) {
    let parsedHost: URL;
    try {
      parsedHost = new URL(`http://${configuredHttpAuthHost}`);
    } catch {
      throw new Error("KNOWLEDGE_GIT_HTTP_AUTH_HOST must be an exact host or host:port");
    }
    if (
      parsedHost.host.toLowerCase() !== configuredHttpAuthHost.toLowerCase()
      || parsedHost.pathname !== "/"
      || parsedHost.username
      || parsedHost.password
    ) {
      throw new Error("KNOWLEDGE_GIT_HTTP_AUTH_HOST must be an exact host or host:port");
    }
    env.KNOWLEDGE_GIT_HTTP_TOKEN_FILE = resolve(cwd, configuredHttpTokenFile);
    env.KNOWLEDGE_GIT_HTTP_AUTH_HOST = parsedHost.host.toLowerCase();
    env.KNOWLEDGE_GIT_HTTP_USERNAME = env.KNOWLEDGE_GIT_HTTP_USERNAME?.trim() || "oauth2";
  }
  env.GIT_ASKPASS = askPassFile;
  env.GIT_TERMINAL_PROMPT = "0";
  // AskPass 需要稳定的英文 Username/Password prompt 才能做最小权限响应。
  env.LC_ALL = "C";
  return true;
}

/** Backward-compatible export for existing callers and tests. */
export const configureGitHubTokenAuthentication = configureGitTokenAuthentication;

export interface GitSourceFetcherOptions {
  /**
   * 是否启用 SSRF 私网 / 环回地址黑名单校验。
   * 默认读环境变量 KNOWLEDGE_SSRF_CHECK（默认开启）；显式传入时优先于环境变量。
   */
  ssrfCheck?: boolean;
}

export class GitSourceFetcher implements ISourceFetcher {
  readonly supportedType: SourceType = "git";

  /** SSRF 私网黑名单校验开关（HTTP(S)-only 协议校验始终生效，不受此开关影响）。 */
  private readonly ssrfCheck: boolean;

  /** 传给 simple-git 的 command-scoped `git -c ...` 配置。 */
  private readonly gitCommandConfig: string[];

  constructor(opts?: GitSourceFetcherOptions) {
    this.ssrfCheck = opts?.ssrfCheck ?? ssrfCheckEnabledFromEnv();
    this.gitCommandConfig = gitHttpConfigFromEnv();
    configureGitTokenAuthentication();
  }

  validate(sourceUrl: string): void {
    // 允许公开 HTTP(S)。私有仓库通过精确 host 限定的 token 文件 + AskPass 鉴权；
    // SSH 不支持，避免把宿主机私钥暴露给 KS。
    if (!/^https?:\/\//i.test(sourceUrl)) {
      throw new Error(
        "only HTTP(S) repositories are supported; SSH repositories are not supported",
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(sourceUrl);
    } catch {
      throw new Error("invalid repo_url: cannot parse HTTP(S) URL");
    }
    if (parsed.username || parsed.password) {
      throw new Error("repo_url must not contain embedded credentials");
    }
    const host = parsed.hostname;
    if (!host) throw new Error("invalid repo_url: URL host is required");
    // R2: SSRF 防护 —— 禁止指向内网 / 环回地址（可经 KNOWLEDGE_SSRF_CHECK=off 关闭）。
    if (this.ssrfCheck && this.isPrivateAddress(host)) {
      throw new Error(`repo_url must not point to private/loopback address: ${host}`);
    }
  }

  async fetch(sourceUrl: string, branch: string, localPath: string): Promise<FetchResult> {
    this.validate(sourceUrl);
    // 浅克隆单分支。注：git clone/fetch 不会拉取远端的 .git/hooks（hooks 是本地态），
    // 所以正常仓库 clone 出来不带可执行钩子；此处不再配置 core.hooksPath
    // （加固版 git 会拒绝该配置：需 allowUnsafeHooksPath）。
    await this.git().clone(sourceUrl, localPath, {
      "--depth": 1,
      "--branch": branch,
    });
    const version = await this.headCommit(localPath);
    return { localPath, version, sourceType: "git" };
  }

  async sync(sourceUrl: string, branch: string, localPath: string): Promise<FetchResult> {
    this.validate(sourceUrl);
    const git = this.git(localPath);
    await git.fetch("origin", branch, { "--depth": 1 });
    await git.reset(ResetMode.HARD, [`origin/${branch}`]);
    // Bug 修复（方案 A）：clean 排除 .codegraph/，否则会删掉 codegraph 的索引库，
    // 导致增量 sync 永远失败、每次回退到全量 clone。
    await git.clean(CleanOptions.FORCE + CleanOptions.RECURSIVE, ["-e", ".codegraph"]);
    const version = await this.headCommit(localPath);
    return { localPath, version, sourceType: "git" };
  }

  // ── 内部 helper ──

  private async headCommit(localPath: string): Promise<string | null> {
    try {
      return (await this.git(localPath).revparse(["HEAD"])).trim().slice(0, 12);
    } catch {
      return null;
    }
  }

  /**
   * 每个 Git 子进程都显式带上 `-c http.version=...`，避免依赖宿主机全局配置。
   * fetch/sync 已通过 validate() 保证远端 URL 为 HTTP(S)。
   */
  private git(baseDir?: string) {
    return simpleGit({
      ...(baseDir ? { baseDir } : {}),
      config: this.gitCommandConfig,
    });
  }

  private isPrivateAddress(host: string): boolean {
    return PRIVATE_ADDR_RE.test(host);
  }
}
