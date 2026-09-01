"use strict";

const fs = require("node:fs");

const CONFIG_DIR = "/generated";
const CONFIG_PATH = `${CONFIG_DIR}/config.yaml`;
const CHECK_INTERVAL_MS = 10_000;

const required = ["PROXY_UPSTREAM_URL", "PROXY_UPSTREAM_API_KEY"];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  throw new Error(`Missing environment: ${missing.join(", ")}`);
}

const configMode = process.env.PROXY_CONFIG_MODE || "memory";
if (!new Set(["memory", "llm-only"]).has(configMode)) {
  throw new Error(`Unsupported PROXY_CONFIG_MODE: ${configMode}`);
}

const defaultPort = configMode === "llm-only" ? 8097 : 8096;
const listenPort = Number.parseInt(
  process.env.PROXY_LISTEN_PORT || String(defaultPort),
  10,
);
if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
  throw new Error(`Invalid PROXY_LISTEN_PORT: ${process.env.PROXY_LISTEN_PORT}`);
}

const gatewayKey = process.env.MEMORY_CORE_GATEWAY_API_KEY || "local";
const commonConfig = {
  server: { host: "0.0.0.0", port: listenPort, forwardTimeoutMs: 600000 },
  upstream: {
    url: process.env.PROXY_UPSTREAM_URL,
    apiKey: process.env.PROXY_UPSTREAM_API_KEY,
  },
  log: { file: "", level: "info", backend: "console" },
};

const config = configMode === "llm-only" ? {
  ...commonConfig,
  tdai: { enabled: false },
  skill: { endpoint: "", serviceToken: "" },
  knowledge: {
    enabled: false,
    endpoint: "",
    serviceToken: "",
    serviceId: "default",
    timeoutMs: 5000,
  },
  auth: { enabled: false, url: "", timeoutMs: 5000 },
  sessionInit: { enabled: false },
  injection: { enabled: false, injectors: [] },
  costGuard: { enabled: false },
  redis: { enabled: false },
} : {
  ...commonConfig,
  tdai: {
    enabled: true,
    endpoint: "http://memory-core:8420",
    apiKey: gatewayKey,
    serviceId: "default",
    memory: {
      enabled: true,
      inject: true,
      writeL0: true,
      recallL1: true,
      injectL2L3: true,
    },
  },
  skill: {
    endpoint: "http://memory-core:8420",
    serviceToken: gatewayKey,
  },
  knowledge: {
    enabled: true,
    endpoint: "http://memory-hub:8424/v3",
    serviceToken: "",
    serviceId: "default",
    timeoutMs: 5000,
  },
  auth: {
    enabled: true,
    url: "http://memory-core:8420",
    timeoutMs: 5000,
    serviceToken: gatewayKey,
  },
  sessionInit: {
    enabled: true,
    maxRetries: 3,
    injectAgentContext: true,
    injectTaskContext: true,
    headerAutoSelect: {
      enabled: true,
      teamHeader: "x-team-id",
      agentHeader: "x-agent-id",
      taskHeader: "x-task-id",
      onMismatch: "form",
    },
  },
  costGuard: { enabled: false },
  injection: {
    enabled: true,
    injectors: ["skill", "knowledge", "tdai-memory"],
  },
  redis: { enabled: false },
};

const expectedConfig = JSON.stringify(config, null, 2);

function writeConfig(reason) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const temporaryPath = `${CONFIG_PATH}.tmp-${process.pid}`;

  try {
    fs.writeFileSync(temporaryPath, expectedConfig, { mode: 0o600 });
    fs.chownSync(temporaryPath, 10001, 10001);
    fs.renameSync(temporaryPath, CONFIG_PATH);
    console.log(
      `[proxy-config-keeper] ${configMode} configuration ready (${reason})`,
    );
  } finally {
    if (fs.existsSync(temporaryPath)) {
      fs.unlinkSync(temporaryPath);
    }
  }
}

function ensureConfig() {
  try {
    const currentConfig = fs.readFileSync(CONFIG_PATH, "utf8");
    if (currentConfig !== expectedConfig) {
      writeConfig("content restored");
    }
  } catch (error) {
    if (error && error.code === "ENOENT") {
      writeConfig("missing file restored");
      return;
    }

    console.error(`[proxy-config-keeper] verification failed: ${error.message}`);
    process.exit(1);
  }
}

writeConfig("startup");
const guardTimer = setInterval(ensureConfig, CHECK_INTERVAL_MS);

function shutdown(signal) {
  console.log(`[proxy-config-keeper] received ${signal}, stopping`);
  clearInterval(guardTimer);
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
