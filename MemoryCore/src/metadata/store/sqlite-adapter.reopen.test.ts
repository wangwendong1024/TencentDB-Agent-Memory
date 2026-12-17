import { DEFAULT_SUPPORTED_AGENTS_FALLBACK } from "../default-supported-agents.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

let dir: string;
let file: string;
let store: SqliteMetadataStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "metadata-"));
  file = join(dir, "metadata.db");
  store = new SqliteMetadataStore(file);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps model groups across restarts and concurrent openers", () => {
  store.init();
  store.ensureDefaultSeeded([...DEFAULT_SUPPORTED_AGENTS_FALLBACK]);
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE meta_instance_upstream_config SET model_id='fixture', version=7");
    const read = () => db.prepare("SELECT * FROM meta_instance_upstream_config").all();
    const saved = read();
    expect(saved).toHaveLength(1);
    const other = new SqliteMetadataStore(file);
    other.init();
    other.close();
    store.close();
    store.init();
    expect(read()).toEqual(saved);
  } finally {
    db.close();
  }
});

it("leaves an incompatible legacy configuration intact", () => {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE meta_instance_upstream_config(model_id TEXT)");
    db.exec("INSERT INTO meta_instance_upstream_config VALUES ('fixture')");
    expect(() => store.init()).toThrow(/Legacy/);
    expect(db.prepare("SELECT model_id FROM meta_instance_upstream_config").get())
      .toEqual({ model_id: "fixture" });
  } finally {
    db.close();
  }
});

it("validates the user and removes their defaults atomically on deletion", () => {
  store.init();
  const { user_id } = store.createUser({ auth_provider: "local", external_id: "x", username: "test" });
  const input = { user_id, team_id: "t", task_id: "k", agent_id: "a" };
  store.upsertUserSessionDefault(input);
  expect(store.getUserSessionDefault(user_id)).toMatchObject(input);
  store.deleteUsers([user_id]);
  expect(store.getUserSessionDefault(user_id)).toBeNull();
  expect(() => store.upsertUserSessionDefault(input)).toThrow(/user does not exist/);
});
