import { create } from "fontkitten";

export function inspectWebFont(buffer: ArrayBuffer) {
  // The decoder reads Uint8Array via DataView. Its Node declaration uses Buffer.
  const font = create(new Uint8Array(buffer) as Buffer);
  if (font.isCollection) return undefined;
  const axes = font.variationAxes;
  const os2 = font["OS/2"];
  if (!os2) return undefined;
  const weight = axes.wght;
  const flags = os2.fsSelection;
  return {
    variable: Object.keys(axes).length > 0,
    bold: (weight?.max ?? os2.usWeightClass) >= 700 || flags.bold,
    italic: Boolean(flags.italic || (axes.ital && axes.ital.max >= 1)),
    oblique: Boolean(
      flags.oblique || (axes.slnt && (axes.slnt.min < 0 || axes.slnt.max > 0)),
    ),
    style: flags.italic ? "italic" : flags.oblique ? "oblique" : "normal",
    weight: weight ? `${weight.min} ${weight.max}` : String(os2.usWeightClass),
    axes: { opsz: axes.opsz ?? null, wdth: axes.wdth ?? null },
  };
}
