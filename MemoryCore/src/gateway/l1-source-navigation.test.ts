import { describe, expect, it, vi } from 'vitest';
import { attachL1Sources } from './l1-source-navigation.js';

const id = 'm_1788930256245_a704a29c';
const row = { record_id: id, team_id: 't', user_id: 'u', agent_id: 'a', task_id: 'task', session_id: 's', version: 0 };
const record = { id, teamId: 't', userId: 'u', agentId: 'a', taskId: 'task', sessionId: 's', version: 0, source_message_ids: ['msg-1'] };
function fixture(overrides = {}, size = 1000) {
  const readFile = vi.fn(async () => JSON.stringify({ ...record, ...overrides }));
  return { store: { queryL1Records: vi.fn(async () => [row]) } as any,
    storage: { getBackend: () => ({ listObjects: async (prefix: string) => { expect(prefix).toBe('records/'); return { entries: [{ key: 'records/2026-09-09.jsonl', size, isDirectory: false }] }; } }), readFile } as any, readFile };
}
describe('L1 source navigation', () => {
  it('does not apply the current caller session to historical L1 sources', async () => {
    const f = fixture(); await attachL1Sources([{ id }], f.store, f.storage, { teamId: 't', sessionId: 'new-session', sessionKey: 'new-key' } as any);
    expect(f.store.queryL1Records.mock.calls[0][0]).not.toHaveProperty('sessionId');
    expect(f.store.queryL1Records.mock.calls[0][0]).not.toHaveProperty('sessionKey');
  });
  it('returns exact source IDs and session without L0 bodies', async () => {
    const f = fixture(); const result = await attachL1Sources([{ id, content: 'fact' }], f.store, f.storage, { teamId: 't' });
    expect(result[0]).toEqual({ id, content: 'fact', source_message_ids: ['msg-1'], source_session_id: 's', source_status: 'available' });
  });
  it.each([{ teamId: 'foreign' }, { sessionId: 'other' }, { version: 2 }, { source_message_ids: ['../../secret'] }])('rejects mismatched or invalid archive provenance %j', async overrides => {
    const f = fixture(overrides); expect((await attachL1Sources([{ id }], f.store, f.storage))[0].source_status).toBe('unavailable');
  });
  it('does not read oversized shards', async () => {
    const f = fixture({}, 9 * 1024 * 1024); await attachL1Sources([{ id }], f.store, f.storage); expect(f.readFile).not.toHaveBeenCalled();
  });
  it('rejects rows from another authenticated scope', async () => {
    const f = fixture(); await attachL1Sources([{ id }], f.store, f.storage, { teamId: 'other' }); expect(f.readFile).not.toHaveBeenCalled();
  });
  it('keeps old search results when optional storage is absent', async () => {
    expect(await attachL1Sources([{ id }], undefined, undefined)).toEqual([{ id, source_message_ids: [], source_status: 'unavailable', source_reason: 'store-unavailable' }]);
  });
});
