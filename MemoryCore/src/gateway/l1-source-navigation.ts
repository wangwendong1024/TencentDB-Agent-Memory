import type { IMemoryStore, L1RecordRow } from "../core/store/types.js";
import type { StorageAdapter } from "../core/storage/adapter.js";

/** Additive API extension. Never returns L0 bodies or scans the whole archive. */
export async function attachL1Sources<T extends { id: string }>(
  items: T[], store: IMemoryStore | undefined, storage: StorageAdapter | undefined,
  isolation?: { teamId?: string; userId?: string; agentId?: string; taskId?: string },
): Promise<Array<T & { source_message_ids: string[]; source_session_id?: string; source_status: string }>> {
  const found = new Map<string, { ids: string[]; session: string }>();
  const rows = new Map<string, L1RecordRow>();
  const ids = items.slice(0, 200).map(item => item.id);
  const requested = new Set(ids);
  let reason = !store ? 'store-unavailable' : !storage ? 'storage-unavailable' : 'record-not-found';
  try {
    if (store) for (let i = 0; i < ids.length; i += 20) {
      // RequestIsolation also carries the caller's session. L1 recall is cross-session.
      const batch = await store.queryL1Records({ teamId: isolation?.teamId, userId: isolation?.userId, agentId: isolation?.agentId, taskId: isolation?.taskId, recordIds: ids.slice(i, i + 20) });
      for (const row of batch) {
        if (!requested.has(row.record_id)) continue;
        if (isolation?.teamId && row.team_id !== isolation.teamId) continue;
        if (isolation?.userId && row.user_id !== isolation.userId) continue;
        if (isolation?.agentId && row.agent_id !== isolation.agentId) continue;
        if (isolation?.taskId && row.task_id !== isolation.taskId) continue;
        rows.set(row.record_id, row);
      }
    }
    if (storage) {
      reason = rows.size ? 'archive-reference-not-found' : 'index-record-not-found';
      const keys = new Set<string>();
      for (const row of rows.values()) {
        const stamp = /^m_(\d{13})_/.exec(row.record_id)?.[1];
        const ms = stamp ? Number(stamp) : Date.parse(row.created_time);
        if (!Number.isFinite(ms)) continue;
        // Shards use server-local dates; allow the adjacent UTC dates.
        for (const delta of [0, -1, 1]) keys.add(`records/${new Date(ms + delta * 86400000).toISOString().slice(0, 10)}.jsonl`);
      }
      let budget = 24 * 1024 * 1024;
      // Local storage lists directories, whereas COS accepts object prefixes.
      const listing = await storage.getBackend().listObjects('records/', { maxKeys: 4096 });
      for (const key of [...keys].slice(0, 6)) {
        const entry = listing.entries.find(e => e.key === key && !e.isDirectory);
        if (!entry || entry.size > budget || entry.size > 8 * 1024 * 1024) continue;
        budget -= entry.size;
        const text = await storage.readFile(key);
        if (!text || Buffer.byteLength(text) > 8 * 1024 * 1024) continue;
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const r = JSON.parse(line);
            const row = rows.get(r.id);
            if (!row || r.teamId !== row.team_id || r.userId !== row.user_id || r.agentId !== row.agent_id || (r.taskId ?? '') !== (row.task_id ?? '') || r.sessionId !== row.session_id || (r.version ?? 0) !== (row.version ?? 0)) continue;
            const refs = Array.isArray(r.source_message_ids) ? r.source_message_ids : [];
            if (refs.length > 200 || !refs.every((id: unknown) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(id))) continue;
            found.set(r.id, { ids: [...new Set<string>(refs)], session: r.sessionId });
          } catch { /* A malformed archive row must not break recall. */ }
        }
        if (found.size === rows.size) break;
      }
    }
  } catch { reason = 'lookup-error'; /* Never expose exception contents. */ }
  return items.map(item => {
    const ref = found.get(item.id);
    return { ...item, source_message_ids: ref?.ids ?? [], ...(ref?.session ? { source_session_id: ref.session } : {}), source_status: ref?.ids.length ? 'available' : 'unavailable', ...(!ref?.ids.length ? { source_reason: reason } : {}) };
  });
}
