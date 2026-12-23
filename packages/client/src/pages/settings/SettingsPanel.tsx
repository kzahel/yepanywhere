import type { ReactNode } from "react";
import { SettingsCaption, type SettingsDoc } from "./SettingsDocLink";
import { SettingsItem } from "./SettingsItem";
import { SharedRowMark } from "./SharedSettingMark";
import { SettingsSearchText } from "./SettingsSearchContext";

/** A single compound setting whose controls share a heading and jump target. */
export function SettingsPanel({
  id,
  title,
  description,
  keywords,
  doc,
  className,
  descriptionClassName,
  heading: Heading = "h3",
  busy,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  keywords?: string[];
  doc?: SettingsDoc;
  className?: string;
  descriptionClassName?: string;
  heading?: "strong" | "h3";
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <SettingsItem
      as="section"
      layout="custom"
      baseClassName={className}
      id={id}
      label={title}
      description={description}
      keywords={keywords}
      containerProps={{ "aria-label": title, "aria-busy": busy }}
    >
      <Heading>
        <SettingsSearchText text={title} />
        <SharedRowMark />
      </Heading>
      {(description || doc) && (
        <p className={descriptionClassName}>
          <SettingsCaption
            text={description && <SettingsSearchText text={description} />}
            doc={doc}
          />
        </p>
      )}
      {children}
    </SettingsItem>
  );
}
