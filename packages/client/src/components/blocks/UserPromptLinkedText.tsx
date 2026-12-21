import type {
  GlossaryArtifact,
  ProjectPathLinkTarget,
} from "@yep-anywhere/shared";
import { Fragment, type ReactNode, useCallback, useMemo } from "react";
import { useGlossaryArtifact } from "../../contexts/GlossaryContext";
import { annotateGlossaryHtml } from "../../lib/glossary/annotateGlossaryHtml";
import { ProjectPathLinkedText } from "../ProjectPathLinkedText";
import { InnerHtml } from "../ui/InnerHtml";
import { LinkifiedText } from "../ui/LinkifiedText";
import { IssueMentionText } from "../IssueMentionText";
import { getPromptMarkdownMedia } from "../../lib/transcriptMarkdownMedia";
import { TranscriptPathMediaRef } from "../TranscriptPathMediaRef";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";

function escapePlainTextHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function GlossaryPlainText({
  artifact,
  text,
}: {
  artifact?: GlossaryArtifact;
  text: string;
}): ReactNode {
  const annotated = useMemo(
    () => annotateGlossaryHtml(escapePlainTextHtml(text), artifact),
    [artifact, text],
  );
  if (!annotated.changed) return text;
  // Escaped plain text annotated by the shared glossary transformer.
  return <InnerHtml as="span" trustedHtml={annotated.html} />;
}

export function UserPromptLinkedTextContent({
  artifact,
  projectPathLinks,
  suppressTrailingUrl,
  text,
}: {
  artifact?: GlossaryArtifact;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
  suppressTrailingUrl?: boolean;
  text: string;
}) {
  const renderGlossaryText = useCallback(
    (plainText: string) => (
      <IssueMentionText
        text={plainText}
        renderText={(text) => (
          <GlossaryPlainText artifact={artifact} text={text} />
        )}
      />
    ),
    [artifact],
  );
  const renderNonPathText = useCallback(
    (plainText: string) => (
      <LinkifiedText
        text={plainText}
        suppressTrailingUrl={suppressTrailingUrl}
        renderText={renderGlossaryText}
      />
    ),
    [renderGlossaryText, suppressTrailingUrl],
  );

  return (
    <ProjectPathLinkedText
      links={projectPathLinks}
      text={text}
      renderText={renderNonPathText}
    />
  );
}

export function UserPromptLinkedText({
  transcriptItemId,
  projectPathLinks,
  suppressTrailingUrl,
  text,
}: {
  projectPathLinks?: readonly ProjectPathLinkTarget[];
  suppressTrailingUrl?: boolean;
  text: string;
  transcriptItemId?: string;
}) {
  const glossary = useGlossaryArtifact();
  const artifact =
    glossary.state === "ready" && glossary.result?.status === "ready"
      ? glossary.result.artifact
      : undefined;

  const projectPath = useOptionalSessionMetadata()?.projectPath;
  const media = useMemo(
    () =>
      transcriptItemId ? getPromptMarkdownMedia(text, transcriptItemId) : [],
    [text, transcriptItemId],
  );
  if (media.length) {
    const snippet = (start: number, end: number, trailing = false) => (
      <UserPromptLinkedTextContent
        artifact={artifact}
        projectPathLinks={projectPathLinks}
        suppressTrailingUrl={trailing && suppressTrailingUrl}
        text={text.slice(start, end)}
      />
    );
    return (
      <>
        {media.map((ref, index) => (
          <Fragment key={ref.id}>
            {snippet(media[index - 1]?.end ?? 0, ref.start)}
            <TranscriptPathMediaRef
              path={ref.path}
              galleryId={ref.id}
              label={ref.label}
              mediaType={ref.mediaType}
              projectPath={projectPath}
            />
          </Fragment>
        ))}
        {snippet(media.at(-1)?.end ?? 0, text.length, true)}
      </>
    );
  }

  return (
    <UserPromptLinkedTextContent
      artifact={artifact}
      projectPathLinks={projectPathLinks}
      suppressTrailingUrl={suppressTrailingUrl}
      text={text}
    />
  );
}
