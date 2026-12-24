import type { UrlProjectId } from "@yep-anywhere/shared";
import { usePublicFileSharesCreatable } from "../hooks/usePublicFileSharesCreatable";
import { writeClipboardTextLater } from "../lib/clipboard";
import {
  type PublicFileShareForm,
  reuseOrCreatePublicFileShareUrl,
} from "../lib/publicFileShareLink";
import {
  ResourceContextMenu,
  type ResourceContextMenuProps,
} from "./FileResourceActions";

/**
 * A file's context menu with **Copy public URL** when this client may mint
 * one. Render it only while the menu is open: it reads the authenticated
 * public-share status.
 */
export function ShareableResourceContextMenu({
  share,
  ...menu
}: Omit<ResourceContextMenuProps, "onCopyPublicUrl"> & {
  share?: { projectId: string; path: string; form?: PublicFileShareForm };
}) {
  const creatable = usePublicFileSharesCreatable();
  return (
    <ResourceContextMenu
      {...menu}
      onCopyPublicUrl={
        creatable && share
          ? () =>
              void writeClipboardTextLater(
                reuseOrCreatePublicFileShareUrl(
                  share.projectId as UrlProjectId,
                  share.path,
                  share.form,
                ),
              )
          : undefined
      }
    />
  );
}
