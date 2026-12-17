/** Routing context only: never use content-derived project markers for authorization. */
type Scope = { teamId?: string; userId?: string; agentId?: string; taskId?: string; sessionId?: string };
function projectHeader(content: string): [string, string] {
  const header = content.split('\n', 6).join('\n');
  const source = /^source_session:\s*([^\r\n]+)$/m.exec(header)?.[1]?.trim() ?? '';
  let workspace = /^workspace:\s*([^\r\n]+)$/m.exec(header)?.[1]?.trim() ?? '';
  workspace = workspace.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:\//.test(workspace)) workspace = workspace.toLowerCase();
  return [source, workspace];
}

export function l1SceneScopeKey(message: Scope & { content: string }): string {
  return JSON.stringify([message.teamId ?? '', message.userId ?? '', message.agentId ?? '',
    message.taskId ?? '', message.sessionId ?? '', ...projectHeader(message.content)]);
}

/** A legacy checkpoint has no project identity, so it cannot safely seed this map. */
export function createL1SceneContext() {
  const scenes = new Map<string, string>();
  return {
    previous(key: string): string | undefined { return scenes.get(key); },
    remember(key: string, scene?: string): void { if (scene) scenes.set(key, scene); },
  };
}
