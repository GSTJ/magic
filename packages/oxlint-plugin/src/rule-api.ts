/**
 * Rule authoring shim.
 *
 * oxlint ships a faster rule API — `createOnce()` — where the visitor object is
 * built once and reused for every file, instead of being rebuilt per file like
 * ESLint's `create()`. oxlint's own types spell out how the two coexist: "`Rule`
 * can have either `create` method, or `createOnce` method. If `createOnce`
 * method is present, `create` is ignored." (`oxlint/dist/plugins-dev.d.ts`,
 * `CreateOnceRule`.)
 *
 * So every rule ships **both**, unconditionally. oxlint picks `createOnce` and
 * ignores `create`; ESLint knows nothing about `createOnce` and uses `create`.
 * No environment detection — probing for an oxlint export would only tell us
 * oxlint is *installed*, not that it is the thing currently linting.
 *
 * `createChecks` is written once and feeds both. Anything that depends on the
 * current file — the filename and `context.options`, which oxlint documents as
 * "rule options for this rule on this file" — must be read inside `before()`,
 * because under `createOnce` the surrounding closure runs only once for the
 * whole lint run.
 */

export type SourceCode = {
  /** The whole file. Readable from `before()` under oxlint, bun lint and ESLint. */
  text?: string;
  getAncestors?: (node: unknown) => { type?: string }[];
  getText?: (node?: unknown) => string;
  getScope?: (node: unknown) => unknown;
};

export type RuleContext = {
  options?: unknown[];
  getFilename?: () => string;
  filename?: string;
  /**
   * oxlint passes the config's `settings` object through to JS plugins
   * unchanged — verified on 1.75.0 — which is what keeps ESLint-shaped
   * `settings["plugin/key"]` conventions working under it.
   */
  settings?: Record<string, unknown>;
  sourceCode?: SourceCode;
  /** ESLint's older accessor. oxlint provides both; older ESLint only this. */
  getSourceCode?: () => SourceCode | undefined;
  report: (descriptor: {
    node: unknown;
    messageId: string;
    data?: Record<string, string>;
    fix?: (fixer: RuleFixer) => unknown;
  }) => void;
};

export type RuleFixer = {
  remove: (node: unknown) => unknown;
  replaceText: (node: unknown, text: string) => unknown;
  replaceTextRange: (range: [number, number], text: string) => unknown;
};

/**
 * Visitor map. `before` runs at the start of each file and `after` at the end,
 * under both APIs — the `create` wrapper below reproduces oxlint's hook
 * semantics for ESLint.
 *
 * `before` may return `false` to say "this rule has nothing to do in this
 * file". The linter then calls none of the rule's visitors and not its `after`
 * hook, and when every JS rule says so it does not walk the file in JavaScript
 * at all. That walk, not the rule bodies, is what a JS rule costs — measured on
 * a 3,288-file corpus, a rule that visits `CallExpression` and never reports
 * costs the same as one that does real work — so answering `false` early is
 * the one optimisation that matters. oxlint documents the return value as
 * `BeforeHook = () => boolean | void`; verified on oxlint 1.75.0 and 1.83.0 and
 * on bun lint.
 */
export type RuleVisitors = Record<string, unknown> & {
  before?: () => boolean | void;
  after?: () => void;
};

export type RuleMeta = {
  type: "problem" | "suggestion" | "layout";
  docs: { description: string; recommended: boolean };
  messages: Record<string, string>;
  schema: unknown[];
  fixable?: "code" | "whitespace";
};

export type EslintRuleModule = {
  meta: RuleMeta;
  create: (context: RuleContext) => Record<string, unknown>;
  createOnce: (context: RuleContext) => RuleVisitors;
};

export const defineOxlintRule = (rule: {
  meta: RuleMeta;
  createChecks: (context: RuleContext) => RuleVisitors;
}): EslintRuleModule => {
  const { meta, createChecks } = rule;

  return {
    meta,

    // oxlint's path. The visitor is built once for the whole run; `before` and
    // `after` are called by oxlint around each file.
    createOnce: createChecks,

    // ESLint's path, ignored by oxlint. ESLint builds a fresh visitor per file,
    // so calling `before` here is exactly equivalent to oxlint calling it at
    // the start of each file. `after` maps onto `Program:exit`.
    create(context) {
      const visitors = createChecks(context);
      // Same contract as oxlint: `false` means no visitor and no `after`.
      if (visitors.before?.() === false) return {};

      const { before: _before, after, ...rest } = visitors;
      if (!after) return rest;

      const ownProgramExit = rest["Program:exit"] as
        | ((node: unknown) => void)
        | undefined;

      return {
        ...rest,
        "Program:exit": (node: unknown) => {
          ownProgramExit?.(node);
          after();
        },
      };
    },
  };
};

/** Read the current file's path across both APIs and both ESLint generations. */
export const currentFilename = (context: RuleContext): string => {
  if (typeof context.getFilename === "function") return context.getFilename();
  return context.filename ?? "";
};

/**
 * The whole file's source text, for `before()` to decide whether a rule has
 * anything to do. `undefined` when the host exposes no source code object, in
 * which case callers must assume the rule applies.
 */
export const fileText = (context: RuleContext): string | undefined => {
  const sourceCode = context.sourceCode ?? context.getSourceCode?.();
  if (!sourceCode) return undefined;
  if (typeof sourceCode.text === "string") return sourceCode.text;
  return sourceCode.getText?.();
};

/**
 * Could any of these identifier names occur in the file?
 *
 * A name reaches the AST only by being spelled in the source, so a file that
 * contains none of them cannot produce a node carrying one. The single
 * exception is an identifier written with a unicode escape (`cre\u0061te` is
 * the identifier `create`), which is why any `\u` in the file answers "maybe".
 * The check is deliberately one-sided: it never says "no" for a file the rule
 * would have reported in, and a "maybe" only costs the walk the rule did before.
 */
export const mayMention = (
  text: string | undefined,
  names: Iterable<string>,
): boolean => {
  if (text === undefined) return true;
  for (const name of names) {
    if (text.includes(name)) return true;
  }
  return text.includes(String.raw`\u`);
};

/**
 * Regex source for one whitespace character or one comment. A line comment
 * stops at every ECMAScript line terminator, not just a line feed, so a file
 * with carriage-return endings cannot have its next line swallowed into a
 * comment and wrongly ruled out.
 */
export const TRIVIUM: string = String.raw`\s|/\*[\s\S]*?\*/|//[^\n\r\u2028\u2029]*`;

/**
 * Regex source for what may sit between two adjacent tokens: whitespace and
 * comments, any number of them. For `before()` patterns that need "this token,
 * then that one" rather than "this text somewhere".
 */
export const TRIVIA: string = String.raw`(?:${TRIVIUM})*`;

/**
 * Optional chaining (`api?.things.useQuery()`, `vi.mock?.("x")`) wraps the
 * callee in a `ChainExpression` node. Rules that match on
 * `callee.type === "MemberExpression"` silently miss those call sites unless
 * they unwrap it first — every callee-matching rule in this plugin goes
 * through here.
 */
export const unwrapCallee = (
  callee: unknown,
): { type?: string; object?: unknown; property?: unknown } => {
  const node = callee as { type?: string; expression?: unknown };
  if (node?.type === "ChainExpression") {
    return node.expression as {
      type?: string;
      object?: unknown;
      property?: unknown;
    };
  }
  return node as { type?: string; object?: unknown; property?: unknown };
};
