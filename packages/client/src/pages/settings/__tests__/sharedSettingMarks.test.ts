import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..");
/** Calls that write a server-wide setting. */
const SERVER_WRITES =
  /^(updateSettings?|updateServerSettings?|setSpeechMethod|setSpeechSmartTurnSettings|setVoiceInputEnabled)$/;

function unmarkedRows(file: string, text: string): string[] {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const writers = new Set<string>();
  const mentionsWriter = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) &&
      (SERVER_WRITES.test(node.text) || writers.has(node.text))) ||
    !!ts.forEachChild(node, (child) => mentionsWriter(child) || undefined);

  // Local handlers that reach a write, directly or through one another.
  const handlers: [string, ts.Node][] = [];
  const collect = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      let value: ts.Expression = node.initializer;
      if (
        ts.isCallExpression(value) &&
        value.expression.getText() === "useCallback"
      )
        value = value.arguments[0]!;
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
        handlers.push([node.name.text, value.body]);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  for (let before = -1; before !== writers.size; ) {
    before = writers.size;
    for (const [name, body] of handlers)
      if (!/^render/.test(name) && mentionsWriter(body)) writers.add(name);
  }

  const unmarked: string[] = [];
  const visit = (node: ts.Node, marked: boolean) => {
    let inside = marked;
    const tag = ts.isJsxElement(node)
      ? node.openingElement
      : ts.isJsxSelfClosingElement(node)
        ? node
        : null;
    if (tag) {
      const name = tag.tagName.getText();
      const shared = tag.attributes.properties.some(
        (property) =>
          ts.isJsxAttribute(property) && property.name.getText() === "shared",
      );
      if (name === "SettingsSection" && shared) inside = true;
      if (
        name === "SettingsItem" &&
        !shared &&
        !inside &&
        ts.isJsxElement(node) &&
        node.children.some(mentionsWriter)
      )
        unmarked.push(
          `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
        );
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(source, false);
  return unmarked;
}

it("marks every settings row that saves to the server as shared", () => {
  const unmarked = readdirSync(DIR)
    .filter((file) => file.endsWith(".tsx"))
    .flatMap((file) =>
      unmarkedRows(file, readFileSync(join(DIR, file), "utf8")),
    );
  expect(unmarked).toEqual([]);
});

it("finds a row that saves through a local handler", () => {
  const row = (attribute: string) => `
    const save = () => void updateSettings({ a: 1 });
    const commit = useCallback(() => save(), []);
    const pane = <SettingsItem ${attribute} label="A"><Switch onCheckedChange={commit} /></SettingsItem>;`;
  expect(unmarkedRows("x.tsx", row(""))).toEqual(["x.tsx:4"]);
  expect(unmarkedRows("x.tsx", row("shared"))).toEqual([]);
});
