import { fallbackRenderer } from "./blocks/FallbackRenderer";
import { textRenderer } from "./blocks/TextRenderer";
import { thinkingRenderer } from "./blocks/ThinkingRenderer";
import { RendererRegistry } from "./registry";

/**
 * Renderers by content block type. `tools/index.tsx` adds the tool-call blocks
 * once its tools exist: a subagent's answer renders through this registry, so
 * importing the tools here would be a cycle.
 */
export const contentRegistry = new RendererRegistry(fallbackRenderer);

contentRegistry.register(textRenderer);
contentRegistry.register(thinkingRenderer);
