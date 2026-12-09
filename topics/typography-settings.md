# Typography settings

> Settings → Appearance → Typography lets each browser choose fonts for controls, titles, prose and code, and preview them together.

## Font choices and specimen

**UI font** controls the interface. **Title override** offers the same choices
and starts empty, so titles inherit the UI font. Selecting a title face applies
it to session titles and right-pane titles, including filenames and app titles.
Clear the override to return to the UI font.

**Prose font** controls transcript text. **Fixed font** controls code.
In the specimen, “System note: applied after reconnect.” shows the italic
face that the browser resolves for prose. To compare upright and italic
letterforms, read that line beside the paragraph beginning “Inline code”.
The session title, composer and code sample each use their own font setting.

**UI size** scales the interface. **Content Size** sets the base prose size.
Separate offsets adjust user turns, tooltips, fixed-width text, thinking and
math. Wrapped line spacing changes the distance between lines of one
paragraph. Paragraph spacing changes the gap between paragraphs.

## WebFont

Choose **WebFont** in any font row and paste a direct font URL, a font
stylesheet URL or a Google Fonts family name into **Font URL or name**.
The field displays the family name. The browser fetches the font from its
source. A stylesheet can supply multiple weights and styles for one family.
An optional **Italic font URL** selects a companion file for that row.
Clearing it restores the main source's handling of italic text.

**Copy and paste between rows.** Select the whole displayed name and copy it.
The clipboard contains the main source URL as plain text. For a family
loaded from a stylesheet, the URL identifies the stylesheet so its weights
and styles travel together. Paste it into any other WebFont row, including
one in a fresh browser. Copying part of the name copies the selected letters.
The companion URL and axis settings belong to each row and can be set
independently.

The pills describe the font files the browser loaded. **var** means the
font has a variable axis. **italic** and **bold** indicate native support;
**oblique** indicates a designed slant. A browser may still synthesize a
style when its pill says **no italic** or **no bold**. Roboto Condensed,
Roboto Mono and JetBrains Mono presets request both upright and italic faces.

The picker shows **Optical size offset** and **Width** when the font supports
those axes. Use the slider or enter a number. An empty field or the leftmost
slider position leaves the axis at its default. An optical-size offset is
relative to the text size, while width takes the font's axis value.

## Checkpoint and transfer

Changes apply immediately. **Checkpoint** remembers the current typography
while the Appearance pane is open. **Revert** restores it, including each
row's font source, italic companion and axis values. **Factory defaults**
resets the typography controls.

The **Copy typography** icon beside the heading copies the four font rows,
their WebFont sources and axes, size offsets, and spacing. Use **Paste
settings** on the receiving browser to preview and apply them. An unset
control takes that browser’s default. Other appearance settings keep their
values. A WebFont that points to a local device or network stays on that
device. See the [clipboard contract](settings-ui-placement.md#explicit-browser-settings-transfer).

Browser settings persist across reloads. **Save from this browser** copies
the preferences into the server slot. **Apply to this browser** restores
those preferences and reloads the page. The slot stores font URLs and
settings. Each browser fetches the font files itself.
