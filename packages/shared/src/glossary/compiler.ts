import {
  flattenGlossaryInlineMarkdown,
  parseGlossaryInline,
  splitGlossaryAlternatives,
} from "./markdown.js";
import {
  normalizeGlossaryCaseText,
  normalizeGlossaryText,
} from "./normalization.js";
import {
  GLOSSARY_ARTIFACT_VERSION,
  GLOSSARY_LIMITS,
  type GlossaryArtifactNode,
  type GlossaryArtifactTerminal,
  type GlossaryCompileDiagnostic,
  type GlossaryCompileResult,
  type GlossaryDefinitionContribution,
  type GlossaryLimits,
  type GlossaryRowInput,
} from "./types.js";

interface PhraseToken {
  required: boolean;
  text: string;
}

interface ExpandedPhrase {
  canonicalLabel: string;
  caseSensitiveForms: string[];
  codeSubword: boolean;
  form: string;
  requiredBoldCodePoints: number;
}

interface WorkingTerminal {
  alternatives: Array<{
    alternativeOrder: number;
    glossaryOrder: number;
    requiredBoldCodePoints: number;
    rowOrder: number;
  }>;
  caseSensitiveForms: Set<string> | null;
  codeSubword: boolean;
  contributions: GlossaryDefinitionContribution[];
  normalizedForm: string;
}

function sentenceInitialCaseForm(text: string): string {
  let offset = 0;
  for (const char of text) {
    const uppercase = char.toUpperCase();
    if (uppercase !== char) {
      return `${text.slice(0, offset)}${uppercase}${text.slice(offset + char.length)}`;
    }
    if (char.toLowerCase() !== char) return text;
    offset += char.length;
  }
  return text;
}

function fail(
  code: GlossaryCompileDiagnostic["code"],
  message: string,
): GlossaryCompileResult {
  return { diagnostic: { code, message }, ok: false };
}

function phraseTokens(
  markdown: string,
  replaceBoldHyphens = false,
): {
  hasBold: boolean;
  hasBoldHyphen: boolean;
  isCodeOnly: boolean;
  requiredBoldCodePoints: number;
  tokens: PhraseToken[];
} {
  const inline = parseGlossaryInline(markdown);
  const tokens: PhraseToken[] = [];
  let buffer = "";
  let bufferRequired = false;
  let requiredBoldCodePoints = 0;

  const flush = () => {
    if (!buffer) return;
    tokens.push({ required: bufferRequired, text: buffer });
    buffer = "";
    bufferRequired = false;
  };

  for (const piece of inline.pieces) {
    if (piece.required) {
      for (const char of piece.text) {
        if (!/\s/u.test(char)) requiredBoldCodePoints += 1;
      }
    }
    const matchText =
      replaceBoldHyphens && piece.required
        ? piece.text.replaceAll("-", " ")
        : piece.text;
    for (const char of matchText) {
      if (/\s/u.test(char)) {
        flush();
        continue;
      }
      buffer += char;
      bufferRequired ||= piece.required;
    }
  }
  flush();
  if (!inline.hasBold) {
    for (const token of tokens) token.required = true;
  }
  return {
    hasBold: inline.hasBold,
    hasBoldHyphen: inline.pieces.some(
      (piece) => piece.required && piece.text.includes("-"),
    ),
    isCodeOnly: inline.isCodeOnly,
    requiredBoldCodePoints,
    tokens,
  };
}

function expandPhrase(
  markdown: string,
  limits: GlossaryLimits,
): ExpandedPhrase[] | GlossaryCompileDiagnostic {
  const canonicalLabel = flattenGlossaryInlineMarkdown(markdown);
  if (!canonicalLabel) {
    return { code: "empty-term", message: "Glossary term is empty" };
  }
  if (Array.from(canonicalLabel).length > limits.maxPhraseCodePoints) {
    return {
      code: "phrase-too-long",
      message: `Glossary phrase exceeds ${limits.maxPhraseCodePoints} code points`,
    };
  }

  const forms = new Map<string, ExpandedPhrase>();
  const parsed = phraseTokens(markdown);
  const caseInsensitive = canonicalLabel.toLowerCase() === canonicalLabel;
  const parsedVariants = parsed.hasBoldHyphen
    ? [parsed, phraseTokens(markdown, true)]
    : [parsed];
  for (const parsedVariant of parsedVariants) {
    const optionalIndexes = parsedVariant.tokens
      .map((token, index) => (token.required ? -1 : index))
      .filter((index) => index >= 0);
    if (optionalIndexes.length > limits.maxOptionalTokens) {
      return {
        code: "too-many-optional-tokens",
        message: `Glossary phrase exceeds ${limits.maxOptionalTokens} optional tokens`,
      };
    }

    const variants = 1 << optionalIndexes.length;
    for (let mask = 0; mask < variants; mask += 1) {
      let optionalPosition = 0;
      const selected = parsedVariant.tokens.filter((token) => {
        if (token.required) return true;
        const include = (mask & (1 << optionalPosition)) !== 0;
        optionalPosition += 1;
        return include;
      });
      const selectedText = selected.map((token) => token.text).join(" ");
      const form = normalizeGlossaryText(selectedText);
      if (!form) continue;
      const caseForm = normalizeGlossaryCaseText(selectedText);
      const caseSensitiveForms = caseInsensitive
        ? []
        : Array.from(new Set([caseForm, sentenceInitialCaseForm(caseForm)]));
      const existing = forms.get(form);
      if (existing) {
        existing.caseSensitiveForms = Array.from(
          new Set([...existing.caseSensitiveForms, ...caseSensitiveForms]),
        );
        continue;
      }
      forms.set(form, {
        canonicalLabel,
        caseSensitiveForms,
        codeSubword: parsedVariant.isCodeOnly,
        form,
        requiredBoldCodePoints: parsedVariant.hasBold
          ? parsedVariant.requiredBoldCodePoints
          : 0,
      });
    }
  }
  return [...forms.values()];
}

function comparePrecedence(
  left: WorkingTerminal["alternatives"][number],
  right: WorkingTerminal["alternatives"][number],
): number {
  return (
    right.requiredBoldCodePoints - left.requiredBoldCodePoints ||
    left.glossaryOrder - right.glossaryOrder ||
    left.rowOrder - right.rowOrder ||
    left.alternativeOrder - right.alternativeOrder
  );
}

function definitionStartsWithLabel(definition: string, label: string): boolean {
  const normalizedDefinition = normalizeGlossaryText(definition);
  const normalizedLabel = normalizeGlossaryText(label);
  if (!normalizedDefinition.startsWith(normalizedLabel)) return false;
  const next = Array.from(
    normalizedDefinition.slice(normalizedLabel.length),
  )[0];
  return (
    next === undefined ||
    (!/[-\u2010\u2011]/u.test(next) && /[\p{White_Space}\p{P}]/u.test(next))
  );
}

function formatDefinitionText(
  contributions: readonly GlossaryDefinitionContribution[],
): string {
  return contributions
    .map((contribution) =>
      definitionStartsWithLabel(
        contribution.definition,
        contribution.canonicalLabel,
      )
        ? contribution.definition
        : `${contribution.canonicalLabel}: ${contribution.definition}`,
    )
    .join("\n\n");
}

function buildTrie(
  terminals: readonly GlossaryArtifactTerminal[],
  maxStates: number,
): GlossaryArtifactNode[] | GlossaryCompileDiagnostic {
  const nodes: GlossaryArtifactNode[] = [
    { failure: 0, outputs: [], transitions: {} },
  ];
  for (
    let terminalIndex = 0;
    terminalIndex < terminals.length;
    terminalIndex += 1
  ) {
    const terminal = terminals[terminalIndex];
    if (!terminal) continue;
    let state = 0;
    for (const char of terminal.normalizedForm) {
      const existing = nodes[state]?.transitions[char];
      if (existing !== undefined) {
        state = existing;
        continue;
      }
      if (nodes.length >= maxStates) {
        return {
          code: "too-many-trie-states",
          message: `Glossary matcher exceeds ${maxStates} trie states`,
        };
      }
      const nextState = nodes.length;
      nodes.push({ failure: 0, outputs: [], transitions: {} });
      nodes[state]!.transitions[char] = nextState;
      state = nextState;
    }
    nodes[state]?.outputs.push(terminalIndex);
  }

  const queue: number[] = [];
  for (const child of Object.values(nodes[0]?.transitions ?? {})) {
    queue.push(child);
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const state = queue[cursor];
    const node = state === undefined ? undefined : nodes[state];
    if (!node) continue;
    for (const [char, child] of Object.entries(node.transitions)) {
      queue.push(child);
      let failure = node.failure;
      while (failure !== 0 && nodes[failure]?.transitions[char] === undefined) {
        failure = nodes[failure]?.failure ?? 0;
      }
      const fallback = nodes[failure]?.transitions[char];
      nodes[child]!.failure =
        fallback !== undefined && fallback !== child ? fallback : 0;
      const inherited = nodes[nodes[child]!.failure]?.outputs ?? [];
      if (inherited.length > 0) {
        nodes[child]!.outputs = [...nodes[child]!.outputs, ...inherited];
      }
    }
  }
  return nodes;
}

/** Merge one expanded phrase of a row's alternative into its form's terminal. */
function addExpandedPhrase(
  working: Map<string, WorkingTerminal>,
  phrase: ExpandedPhrase,
  row: GlossaryRowInput,
  alternativeOrder: number,
  definition: string,
): void {
  let terminal = working.get(phrase.form);
  if (!terminal) {
    terminal = {
      alternatives: [],
      caseSensitiveForms:
        phrase.caseSensitiveForms.length === 0
          ? null
          : new Set(phrase.caseSensitiveForms),
      codeSubword: phrase.codeSubword,
      contributions: [],
      normalizedForm: phrase.form,
    };
    working.set(phrase.form, terminal);
  } else {
    terminal.codeSubword ||= phrase.codeSubword;
    if (phrase.caseSensitiveForms.length === 0) {
      terminal.caseSensitiveForms = null;
    } else if (terminal.caseSensitiveForms) {
      for (const caseForm of phrase.caseSensitiveForms) {
        terminal.caseSensitiveForms.add(caseForm);
      }
    }
  }
  terminal.alternatives.push({
    alternativeOrder,
    glossaryOrder: row.glossaryOrder,
    requiredBoldCodePoints: phrase.requiredBoldCodePoints,
    rowOrder: row.rowOrder,
  });
  const contributionKey = `${row.glossaryOrder}\0${row.rowOrder}`;
  const alreadyContributes = terminal.contributions.some(
    (contribution) =>
      `${contribution.glossaryOrder}\0${contribution.rowOrder}` ===
      contributionKey,
  );
  if (!alreadyContributes) {
    terminal.contributions.push({
      alternativeOrder,
      canonicalLabel: phrase.canonicalLabel,
      definition,
      glossaryDirectory: row.glossaryDirectory,
      glossaryOrder: row.glossaryOrder,
      rowOrder: row.rowOrder,
    });
  }
}

/** Order a finished form's definitions and take its winning alternative. */
function toArtifactTerminal(
  terminal: WorkingTerminal,
): GlossaryArtifactTerminal | null {
  terminal.contributions.sort(
    (left, right) =>
      left.glossaryOrder - right.glossaryOrder ||
      left.rowOrder - right.rowOrder ||
      left.alternativeOrder - right.alternativeOrder,
  );
  terminal.alternatives.sort(comparePrecedence);
  const precedence = terminal.alternatives[0];
  if (!precedence) return null;
  return {
    alternativeOrder: precedence.alternativeOrder,
    caseSensitiveForms: terminal.caseSensitiveForms
      ? [...terminal.caseSensitiveForms].sort()
      : [],
    codePointLength: Array.from(terminal.normalizedForm).length,
    ...(terminal.codeSubword ? { codeSubword: true } : {}),
    contributions: terminal.contributions,
    definitionText: formatDefinitionText(terminal.contributions),
    glossaryOrder: precedence.glossaryOrder,
    normalizedForm: terminal.normalizedForm,
    requiredBoldCodePoints: precedence.requiredBoldCodePoints,
    rowOrder: precedence.rowOrder,
  };
}

export function compileGlossaryArtifact(
  rows: readonly GlossaryRowInput[],
  sourceVersion: string,
  limits: GlossaryLimits = GLOSSARY_LIMITS,
): GlossaryCompileResult {
  if (rows.length > limits.maxRows) {
    return fail(
      "too-many-rows",
      `Glossary graph exceeds ${limits.maxRows} rows`,
    );
  }

  const working = new Map<string, WorkingTerminal>();
  let alternativeCount = 0;
  let expandedFormCount = 0;

  for (const row of rows) {
    const definition = flattenGlossaryInlineMarkdown(row.definitionMarkdown);
    const alternatives = splitGlossaryAlternatives(row.termMarkdown);
    alternativeCount += alternatives.length;
    if (alternativeCount > limits.maxAlternatives) {
      return fail(
        "too-many-alternatives",
        `Glossary graph exceeds ${limits.maxAlternatives} alternatives`,
      );
    }
    for (
      let alternativeOrder = 0;
      alternativeOrder < alternatives.length;
      alternativeOrder += 1
    ) {
      const alternative = alternatives[alternativeOrder] ?? "";
      const expanded = expandPhrase(alternative, limits);
      if (!Array.isArray(expanded)) return { diagnostic: expanded, ok: false };
      expandedFormCount += expanded.length;
      if (expandedFormCount > limits.maxExpandedForms) {
        return fail(
          "too-many-expanded-forms",
          `Glossary graph exceeds ${limits.maxExpandedForms} expanded forms`,
        );
      }
      for (const phrase of expanded) {
        addExpandedPhrase(working, phrase, row, alternativeOrder, definition);
      }
    }
  }

  const terminals: GlossaryArtifactTerminal[] = [];
  for (const terminal of working.values()) {
    if (terminal.contributions.length > limits.maxDefinitionParagraphsPerForm) {
      return fail(
        "too-many-definition-paragraphs",
        `Glossary form exceeds ${limits.maxDefinitionParagraphsPerForm} definition paragraphs`,
      );
    }
    const artifactTerminal = toArtifactTerminal(terminal);
    if (artifactTerminal) terminals.push(artifactTerminal);
  }
  terminals.sort((left, right) =>
    left.normalizedForm.localeCompare(right.normalizedForm),
  );
  const nodes = buildTrie(terminals, limits.maxTrieStates);
  if (!Array.isArray(nodes)) return { diagnostic: nodes, ok: false };

  return {
    artifact: {
      nodes,
      sourceVersion,
      terminals,
      version: GLOSSARY_ARTIFACT_VERSION,
    },
    ok: true,
  };
}
