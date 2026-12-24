import { memo } from "react";
import { contentRegistry } from "./contentRegistry";
import type { ContentBlock, RenderContext } from "./types";

interface Props {
  block: ContentBlock;
  context: RenderContext;
}

/**
 * Dispatcher component that renders a content block using the appropriate renderer
 */
export const ContentBlockRenderer = memo(function ContentBlockRenderer({
  block,
  context,
}: Props) {
  return <>{contentRegistry.render(block, context)}</>;
});
