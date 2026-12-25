import { getQuoteReplyButtonModeLabel } from "./appearanceOptionLabels";
import rowsStyles from "./SettingsRows.module.css";
import {
  QUOTE_REPLY_BUTTON_MODES,
  type useQuoteReplyButtonMode,
} from "../../hooks/useQuoteReplyButtonMode";
import { SettingsItem } from "./SettingsItem";
import { useI18n } from "../../i18n";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SelectionActionButton } from "../../components/ui/SelectionActionCluster";
import { Switch } from "../../components/ui/Switch";
import type { useSelectionActionPreferences } from "../../hooks/useSelectionActionPreferences";

type QuoteSelectionActionSettingsProps = ReturnType<
  typeof useQuoteReplyButtonMode
> &
  ReturnType<typeof useSelectionActionPreferences>;

/** Quote-reply button placement and the actions offered on selected text. */
export function QuoteSelectionActionSettings({
  quoteReplyButtonMode,
  setQuoteReplyButtonMode,
  selectionQuoteActionEnabled,
  setSelectionQuoteActionEnabled,
  selectionTextCopyActionEnabled,
  setSelectionTextCopyActionEnabled,
  selectionSourceCopyActionEnabled,
  setSelectionSourceCopyActionEnabled,
  selectionRichCopyActionEnabled,
  setSelectionRichCopyActionEnabled,
  selectionNewSessionActionEnabled,
  setSelectionNewSessionActionEnabled,
}: QuoteSelectionActionSettingsProps) {
  const { t } = useI18n();
  const translate = (key: string) => t(key as never);

  return (
    <>
      <SettingsItem
        label={t("appearanceQuoteReplyButtonsTitle")}
        description={t("appearanceQuoteReplyButtonsDescription")}
        valueText={getQuoteReplyButtonModeLabel(
          quoteReplyButtonMode,
          translate,
        )}
        className={rowsStyles.itemWideControl}
      >
        <div className={rowsStyles.itemActions}>
          <SegmentedControl
            aria-label={t("appearanceQuoteReplyButtonsTitle")}
            options={QUOTE_REPLY_BUTTON_MODES.map((mode) => ({
              value: mode,
              label: getQuoteReplyButtonModeLabel(mode, translate),
            }))}
            value={quoteReplyButtonMode}
            onChange={setQuoteReplyButtonMode}
          />
        </div>
      </SettingsItem>
      <SettingsItem
        label={t("appearanceSelectionQuoteActionTitle")}
        description={t("appearanceSelectionQuoteActionDescription")}
      >
        <SelectionActionButton
          kind="quote"
          label={t("sessionQuoteSelection")}
          specimen
        />
        <Switch
          aria-label={t("appearanceSelectionQuoteActionTitle")}
          checked={selectionQuoteActionEnabled}
          onCheckedChange={setSelectionQuoteActionEnabled}
        />
      </SettingsItem>
      <SettingsItem
        label={t("appearanceSelectionTextCopyActionTitle" as never)}
        description={t("appearanceSelectionTextCopyActionDescription" as never)}
      >
        <SelectionActionButton
          kind="text"
          label={t("sessionCopySelectionText" as never)}
          specimen
        />
        <Switch
          aria-label={t("appearanceSelectionTextCopyActionTitle" as never)}
          checked={selectionTextCopyActionEnabled}
          onCheckedChange={setSelectionTextCopyActionEnabled}
        />
      </SettingsItem>
      <SettingsItem
        label={t("appearanceSelectionSourceCopyActionTitle")}
        description={t("appearanceSelectionSourceCopyActionDescription")}
      >
        <SelectionActionButton
          kind="source"
          label={t("sessionCopySelectionSource")}
          specimen
        />
        <Switch
          aria-label={t("appearanceSelectionSourceCopyActionTitle")}
          checked={selectionSourceCopyActionEnabled}
          onCheckedChange={setSelectionSourceCopyActionEnabled}
        />
      </SettingsItem>
      <SettingsItem
        label={t("appearanceSelectionRichCopyActionTitle")}
        description={t("appearanceSelectionRichCopyActionDescription")}
      >
        <SelectionActionButton
          kind="rich"
          label={t("sessionCopySelectionRich")}
          specimen
        />
        <Switch
          aria-label={t("appearanceSelectionRichCopyActionTitle")}
          checked={selectionRichCopyActionEnabled}
          onCheckedChange={setSelectionRichCopyActionEnabled}
        />
      </SettingsItem>
      <SettingsItem
        label={t("appearanceSelectionNewSessionActionTitle" as never)}
        description={t(
          "appearanceSelectionNewSessionActionDescription" as never,
        )}
      >
        <SelectionActionButton
          kind="newSession"
          label={t("sessionNewSessionFromSelection" as never)}
          specimen
        />
        <Switch
          aria-label={t("appearanceSelectionNewSessionActionTitle" as never)}
          checked={selectionNewSessionActionEnabled}
          onCheckedChange={setSelectionNewSessionActionEnabled}
        />
      </SettingsItem>
    </>
  );
}
