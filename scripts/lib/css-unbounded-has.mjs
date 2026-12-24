import postcss from "postcss";
import selectorParser from "postcss-selector-parser";

const IDENTIFYING = new Set(["attribute", "class", "id"]);
/** Tags on so much of a page that they identify nothing. */
const GENERIC_TAGS = new Set(["div", "span"]);
/** Pseudo-classes that match whatever their arguments match. */
const TRANSPARENT = new Set([":is", ":where", ":global", ":local"]);

/** The compounds of a complex selector; the last is the styled element. */
function splitCompounds(selector) {
  const compounds = [[]];
  selector.each((node) => {
    if (node.type === "combinator") compounds.push([]);
    else compounds.at(-1).push(node);
  });
  return compounds;
}

/** Whether something limits which elements the compound matches. */
function isIdentified(compound) {
  return compound.some((node) => {
    if (IDENTIFYING.has(node.type)) return true;
    if (node.type === "tag") return !GENERIC_TAGS.has(node.value.toLowerCase());
    return (
      TRANSPARENT.has(node.value) &&
      node.nodes.length > 0 &&
      node.nodes.every((inner) => isIdentified(splitCompounds(inner).at(-1)))
    );
  });
}

function isUnbounded(selector) {
  const ancestors = splitCompounds(selector);
  const subject = ancestors.pop();
  if (
    ancestors.flat().some((node) => node.toString().includes(":has(")) &&
    !isIdentified(subject)
  ) {
    return true;
  }
  // Chromium tracks a wrapped selector by itself, so a class beside the
  // wrapper does not bound it: `.x:is(.a:has(.b) > :first-child)`.
  return subject.some(
    (node) =>
      (TRANSPARENT.has(node.value) || node.value === ":not") &&
      node.nodes.some(isUnbounded),
  );
}

/** The rule's selector with native nesting written out. */
function resolvedSelector(rule) {
  let parent = rule.parent;
  while (parent && parent.type !== "rule") parent = parent.parent;
  if (!parent) return rule.selector;
  const scope = `:is(${resolvedSelector(parent)})`;
  return selectorParser((root) => {
    root.each((selector) => {
      let nested = false;
      selector.walkNesting((node) => {
        nested = true;
        node.value = scope;
      });
      if (nested) return;
      const relative = selector.first?.type === "combinator";
      selector.prepend(
        selectorParser.tag({ value: relative ? scope : `${scope} ` }),
      );
    });
  }).processSync(rule.selector);
}

/**
 * Selectors such as `.a:has(.b) > :first-child`, whose `:has()` decides the
 * style of elements that nothing identifies. Chromium then recalculates the
 * style of the whole page as elements are inserted anywhere in it.
 */
export function unboundedHasSelectors(css) {
  const found = [];
  postcss.parse(css).walkRules((rule) => {
    selectorParser((root) => {
      root.each((selector) => {
        if (isUnbounded(selector)) {
          found.push({
            line: rule.source.start.line,
            selector: selector.toString().trim(),
          });
        }
      });
    }).processSync(resolvedSelector(rule));
  });
  return found;
}
