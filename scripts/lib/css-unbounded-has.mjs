import postcss from "postcss";
import selectorParser from "postcss-selector-parser";

const IDENTIFYING = new Set(["attribute", "class", "id", "tag"]);

/** Whether a class, attribute, ID or tag limits what the compound matches. */
function isIdentified(compound) {
  return compound.some((node) => {
    if (IDENTIFYING.has(node.type)) return true;
    return (
      [":is", ":where"].includes(node.value) &&
      node.nodes.every((inner) => isIdentified(inner.nodes))
    );
  });
}

/**
 * Selectors such as `.a:has(.b) > :first-child`, whose `:has()` decides the
 * style of elements that nothing identifies. Chromium then recalculates the
 * style of the whole page whenever an element is inserted anywhere in it.
 */
export function unboundedHasSelectors(css) {
  const found = [];
  postcss.parse(css).walkRules((rule) => {
    selectorParser((root) => {
      root.each((selector) => {
        const compounds = [[]];
        selector.each((node) => {
          if (node.type === "combinator") compounds.push([]);
          else compounds.at(-1).push(node);
        });
        const subject = compounds.pop();
        const relational = compounds.flat().some((node) => {
          return node.toString().includes(":has(");
        });
        if (relational && !isIdentified(subject)) {
          found.push({
            line: rule.source.start.line,
            selector: selector.toString().trim(),
          });
        }
      });
    }).processSync(rule.selector);
  });
  return found;
}
