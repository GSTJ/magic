/**
 * Port of `react-native/no-unused-styles` from
 * `eslint-plugin-react-native@5.0.0` (`lib/rules/no-unused-styles.js`).
 *
 * Copyright (c) 2015 Tom Hastjarjanto. Licensed under the MIT licence; the full
 * notice is in `THIRD-PARTY-NOTICES.md` next to this package's README.
 *
 * A `StyleSheet.create` entry nothing reads is dead weight that still gets
 * registered at startup, and it is the usual residue of a deleted component.
 *
 * The matching is deliberately shallow, and every part of that is load-bearing
 * for which diagnostics appear:
 *
 * - A use is any `sheetName.entryName` member expression anywhere in the file,
 *   regardless of scope. `styles.row` in a comment-dead branch still counts.
 * - `styles.row.color` counts as nothing: upstream skips a member expression
 *   whose parent is another member expression, so the deeper access marks
 *   neither. Same for `styles["row"]`, whose property is not an identifier.
 * - Cross-file use is invisible. That is what the component gate below is for.
 *
 * **The component gate.** Upstream reports nothing unless it detected a React
 * component in the file, which is what keeps a shared `styles.ts` — sheets
 * exported and consumed elsewhere — from being reported as entirely unused. The
 * gate is reproduced in `components.ts`; see the divergences recorded there.
 *
 * **Anonymous sheets.** `StyleSheet.create({...})` bound to nothing has no name
 * upstream can print, and its entries are filed under the literal string
 * `"undefined"` — so the message reads `Unused style detected: undefined.row`.
 * Preserved; see `styleSheetName`.
 */

import {
  defineOxlintRule,
  type EslintRuleModule,
  fileText,
  type RuleContext,
} from "../../rule-api.ts";
import { createComponentDetector } from "./components.ts";
import {
  isStyleSheetDeclaration,
  mayDeclareStyleSheet,
  type Node,
  recordStyleReference,
  styleDeclarations,
  styleSheetName,
  styleSheetObjectNames,
} from "./stylesheet.ts";

const MESSAGE_ID = "unusedStyle";

export const noUnusedStyles: EslintRuleModule = defineOxlintRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow unused StyleSheet.create entries",
      recommended: false,
    },
    messages: {
      [MESSAGE_ID]: "Unused style detected: {{sheet}}.{{entry}}",
    },
    schema: [],
  },

  createChecks(context: RuleContext) {
    const components = createComponentDetector(context);
    let sheets = new Map<string, Node[]>();
    let references = new Map<string, Set<string>>();
    let objectNames = ["StyleSheet"];

    // Upstream folds component detection into the rule's own visitor map. The
    // node types are the ones its detection instructions cover; anything not
    // listed here was never fed to the detector upstream either.
    const detect = (node: unknown) => {
      components.visit(node as Node);
    };

    const reportUnused = (sheet: string, declared: Node[]): void => {
      const used = references.get(sheet);
      for (const property of declared) {
        const entry = (property.key as Node | undefined)?.name;
        if (!used?.has(entry as string)) {
          context.report({
            node: property,
            messageId: MESSAGE_ID,
            data: { sheet, entry: String(entry) },
          });
        }
      }
    };

    return {
      before() {
        sheets = new Map();
        references = new Map();
        objectNames = styleSheetObjectNames(context);
        components.reset();
        // No sheet, nothing to report — and this rule otherwise visits every
        // function, object literal, member expression and call in the file.
        return mayDeclareStyleSheet(fileText(context), objectNames);
      },

      ClassDeclaration: detect,
      FunctionDeclaration: detect,
      FunctionExpression: detect,
      ArrowFunctionExpression: detect,
      ThisExpression: detect,
      ReturnStatement: detect,

      ObjectExpression: detect,

      MemberExpression(node: unknown) {
        recordStyleReference(node as Node, references);
      },

      CallExpression(node: unknown) {
        if (!isStyleSheetDeclaration(node, objectNames)) return;
        // A second sheet bound to the same name replaces the first, as upstream.
        sheets.set(
          styleSheetName(node as Node),
          styleDeclarations(node as Node),
        );
      },

      after() {
        if (sheets.size > 0 && components.found()) {
          // Sheet order, then declaration order within a sheet — the order
          // upstream reports in.
          for (const [sheet, declared] of sheets) reportUnused(sheet, declared);
        }

        sheets = new Map();
        references = new Map();
      },
    };
  },
});

export default noUnusedStyles;
