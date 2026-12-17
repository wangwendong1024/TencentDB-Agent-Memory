import { describe, expect, it } from 'vitest';
import { createL1SceneContext, l1SceneScopeKey } from './l1-scene-isolation.js';
const base = { teamId:'t', userId:'u', agentId:'a', taskId:'job', sessionId:'shared', content:'source_session: thread1\nworkspace: C:\\workspace\\Kwt\\mp103\nresult' };
describe('L1 scene isolation', () => {
  it.each(['teamId', 'userId', 'agentId', 'taskId', 'sessionId'])('isolates %s', field => {
    expect(l1SceneScopeKey(base)).not.toBe(l1SceneScopeKey({ ...base, [field]: 'other' }));
  });
  it('isolates MP103 from RK3588 even with shared MCP session', () => {
    const ctx = createL1SceneContext(); const key = l1SceneScopeKey(base); ctx.remember(key, 'MP103');
    expect(ctx.previous(l1SceneScopeKey({ ...base, content: base.content.replace('mp103', 'RK3588_video') }))).toBeUndefined();
    expect(ctx.previous(key)).toBe('MP103');
  });
  it('isolates source conversations', () => { expect(l1SceneScopeKey(base)).not.toBe(l1SceneScopeKey({ ...base, content: base.content.replace('thread1','thread2') })); });
  it('normalizes Windows case and separators', () => { expect(l1SceneScopeKey(base)).toBe(l1SceneScopeKey({ ...base, content: 'source_session: thread1\nworkspace: c:/WORKSPACE/Kwt/mp103/\nresult' })); });
  it('does not give headerless messages the last known project', () => {
    const ctx = createL1SceneContext(); ctx.remember(l1SceneScopeKey(base), 'MP103');
    expect(ctx.previous(l1SceneScopeKey({ ...base, content: 'unscoped result' }))).toBeUndefined();
  });
  it('does not carry unscoped checkpoint scenes between batches', () => { expect(createL1SceneContext().previous(l1SceneScopeKey(base))).toBeUndefined(); });
});
