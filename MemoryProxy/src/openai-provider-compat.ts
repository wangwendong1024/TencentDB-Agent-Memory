import type { ForwardTarget } from "./guard-adapter.js";

const SILICONFLOW_HOST = "api.siliconflow.cn";
const GLM_Z1_MODEL = "THUDM/GLM-Z1-9B-0414";

export type CompatibilityMode = "named" | "auto" | null;

export function rewriteOpenAiBodyForProvider(
  body: Record<string, unknown>,
  target: Pick<ForwardTarget, "url" | "model">,
): { body: Record<string, unknown>; mode: CompatibilityMode } {
  let hostname: string;
  try {
    hostname = new URL(target.url).hostname.toLowerCase();
  } catch {
    return { body, mode: null };
  }

  const model = typeof body.model === "string" ? body.model : target.model;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (
    hostname !== SILICONFLOW_HOST ||
    model !== GLM_Z1_MODEL ||
    body.tool_choice !== "required" ||
    tools.length === 0
  ) {
    return { body, mode: null };
  }

  if (tools.length === 1) {
    const tool = tools[0] as {
      type?: unknown;
      function?: { name?: unknown };
    };
    const name =
      tool.type === "function" &&
      typeof tool.function?.name === "string" &&
      tool.function.name.length > 0
        ? tool.function.name
        : "";
    if (name) {
      return {
        body: {
          ...body,
          tool_choice: {
            type: "function",
            function: { name },
          },
        },
        mode: "named",
      };
    }
  }

  return {
    body: { ...body, tool_choice: "auto" },
    mode: "auto",
  };
}
