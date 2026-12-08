import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";

import ts from "typescript";

// Agent-first docs check, run by `pnpm test:package` (CI Build job, after
// `pnpm build`). Fails when the README loses a required section or its order,
// the install command or first example moves below line 40, a code block has no
// or a non-allowlisted language tag or a `...` gap, a relative link or anchor
// breaks, a public export lacks TSDoc, a README API row or a docs/API.md
// heading, a `throw` in src/ is not documented in "Errors and fixes", a README or docs/API.md TypeScript example stops
// type-checking against the built package (dist/), or the shared vllnt blocks
// (README Links and footer, llms.txt Ecosystem) drift. It also fails when a
// shipped or tracked file mentions the retired vllnt domain.

/**
 * @typedef {{
 *   closed: boolean,
 *   code: string,
 *   exact: boolean,
 *   fenced: number[],
 *   file: string,
 *   lang: string,
 *   line: number,
 * }} Block
 * @typedef {Block & { path: string }} Example
 * @typedef {Example & { at: string }} Placed
 * @typedef {{ level: number, line: number, text: string }} Heading
 * @typedef {{ re: RegExp, text: string }} Literal
 * @typedef {{ file: string, node: ts.ThrowStatement, source: ts.SourceFile }} Throw
 * @typedef {{
 *   dependencies?: Record<string, string>,
 *   description?: string,
 *   exports: Record<string, unknown>,
 *   keywords?: unknown,
 *   name: string,
 *   peerDependencies?: Record<string, string>,
 *   repository?: { url?: string },
 * }} Package
 */

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
/** @param {string} file */
const read = (file) => readFileSync(join(ROOT, file), "utf8");
/** @type {string[]} */
const errors = [];
/** @param {string} message */
const fail = (message) => {
  errors.push(message);
};

/** @type {Package} */
const package_ = JSON.parse(read("package.json"));
const NAME = package_.name.replace(/^@[^/]+\//, "");
const REPO = (package_.repository?.url ?? "")
  .replace(/^git\+/, "")
  .replace(/\.git$/, "");
const OSS = "https://oss.vllnt.com";
const DOCS = ["README.md", "docs/API.md", "llms.txt", "CHANGELOG.md"];
const README = read("README.md");
const API = read("docs/API.md");
const LLMS = read("llms.txt");
const readmeLines = README.split("\n");

if (!existsSync(join(ROOT, "dist/client/index.d.ts"))) {
  console.error("FAIL dist/ is missing: run `pnpm build` before this check");
  // eslint-disable-next-line unicorn/no-process-exit -- every check below reads dist/; stop here instead of failing on each one
  process.exit(1);
}

// ── Markdown helpers ─────────────────────────────────────────────────────────
// Fenced code blocks as Markdown renders them: an opening fence is 3+ backticks
// or tildes indented 0-3 spaces; it closes at a line with the same character,
// at least as long, indented 0-3 spaces; an unclosed fence runs to the end.
// Every check uses these fences, so no fence shape can hide a block or a
// heading. The block loop below then rejects every shape except ``` at column 0.
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
/**
 * The index of the line that closes the fence `marker` opened at `index`, or -1.
 * @param {string[]} lines
 * @param {number} index
 * @param {string} marker
 */
function closingFence(lines, index, marker) {
  return lines.findIndex((candidate, other) => {
    if (other <= index) return false;
    const close = FENCE.exec(candidate);
    const closer = close?.[2] ?? "";
    return (
      closer !== "" &&
      closer.startsWith(marker.charAt(0)) &&
      closer.length >= marker.length &&
      (close?.[3] ?? "").trim() === ""
    );
  });
}

/** @param {string} markdown @param {string} file @returns {Block[]} */
function codeBlocks(markdown, file) {
  /** @type {Block[]} */
  const blocks = [];
  const lines = markdown.split("\n");
  // The line after the last fence seen; lines inside a block are not openers.
  let resume = 0;
  lines.forEach((line, index) => {
    const open = index < resume ? undefined : FENCE.exec(line);
    if (!open) return;
    const [, indent = "", marker = "", info = ""] = open;
    const end = closingFence(lines, index, marker);
    const last = end === -1 ? lines.length : end;
    blocks.push({
      closed: end !== -1,
      code: lines.slice(index + 1, last).join("\n"),
      exact:
        indent === "" &&
        marker === "```" &&
        (end === -1 || lines[end] === "```"),
      fenced: lines.slice(index, last + 1).map((_, k) => index + k + 1),
      file,
      lang: info.trim(),
      line: index + 1,
    });
    resume = last + 1;
  });
  return blocks;
}

/** @param {string} markdown @returns {Heading[]} */
function headings(markdown) {
  /** @type {Heading[]} */
  const out = [];
  const inFence = new Set(
    codeBlocks(markdown, "").flatMap((block) => block.fenced),
  );
  markdown.split("\n").forEach((line, index) => {
    const match = inFence.has(index + 1)
      ? undefined
      : /^(#{1,6}) (.+)$/.exec(line);
    if (match)
      out.push({
        level: match[1]?.length ?? 0,
        line: index + 1,
        text: (match[2] ?? "").trim(),
      });
  });
  return out;
}

/** @param {string} text */
const slug = (text) =>
  text
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N} _-]/gu, "")
    .replaceAll(" ", "-");

/** @param {string} file */
function anchors(file) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  return new Set(
    headings(read(file)).map(({ text }) => {
      const base = slug(text);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}-${count}`;
    }),
  );
}

/** @param {string} markdown @param {string} name */
function section(markdown, name) {
  const lines = markdown.split("\n");
  const at = headings(markdown).find((h) => h.level === 2 && h.text === name);
  if (!at) return "";
  const next = headings(markdown).find((h) => h.level <= 2 && h.line > at.line);
  return lines.slice(at.line, next ? next.line - 1 : undefined).join("\n");
}

/** @param {string} text */
const tableRows = (text) => text.split("\n").filter((l) => l.startsWith("|"));

// ── README structure ─────────────────────────────────────────────────────────
const SECTIONS = [
  "For coding agents",
  "When to use",
  "Install",
  "Quick start",
  "API",
  "Common tasks",
  "Errors and fixes",
  "Limits and gotchas",
  "Compatibility",
  "Testing",
  "Security",
  "Related packages",
  "Contributing",
  "Links",
  "License",
];
const readmeHeadings = headings(README);
if (readmeLines[0] !== `# ${package_.name}`)
  fail(`README line 1 must be "# ${package_.name}"`);
const h2 = readmeHeadings.filter((h) => h.level === 2).map((h) => h.text);
if (JSON.stringify(h2) !== JSON.stringify(SECTIONS))
  fail(
    `README "##" sections must be exactly, in order: ${SECTIONS.join(" > ")}; found ${h2.join(" > ")}`,
  );
SECTIONS.forEach((name) => {
  if (h2.includes(name) && section(README, name).trim() === "")
    fail(`README "## ${name}" is empty; say in one line why it does not apply`);
});

const agentsNote = section(README, "For coding agents").trim().split("\n");
if (agentsNote.length > 3)
  fail(
    `README "For coding agents" must be 3 lines at most (has ${agentsNote.length})`,
  );

const whenToUse = section(README, "When to use");
const useBullets = (whenToUse.match(/^- Use it when /gm) ?? []).length;
const avoidBullets = (whenToUse.match(/^- Do not use it when /gm) ?? []).length;
if (useBullets < 2 || useBullets > 4)
  fail(
    `README "When to use" needs 2 to 4 "- Use it when" bullets (has ${useBullets})`,
  );
if (avoidBullets < 1 || avoidBullets > 3)
  fail(
    `README "When to use" needs 1 to 3 "- Do not use it when" bullets (has ${avoidBullets})`,
  );

/** @param {string} text */
const escapeRe = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The package name must end the token (optionally `@<version>`), so
// `pnpm add @vllnt/convex-experiments-foo` does not count.
const installPattern = new RegExp(
  `^(npm|pnpm|yarn|bun) (install|add) ${escapeRe(package_.name)}(@[\\w.-]+)?$`,
);
const installLine = readmeLines.findIndex((l) => installPattern.test(l)) + 1;
if (installLine === 0 || installLine > 40)
  fail(
    `README install command must be within lines 1-40 (line ${installLine || "none"})`,
  );
const quickStart = readmeHeadings.find((h) => h.text === "Quick start");
const firstExample = quickStart
  ? codeBlocks(README, "README.md").find((b) => b.line > quickStart.line)
  : undefined;
if (!firstExample || firstExample.line > 40)
  fail(
    `README first Quick start example must start within lines 1-40 (line ${firstExample?.line ?? "none"})`,
  );
readmeLines.forEach((l, index) => {
  if (
    /img\.shields\.io|badge\.svg/.test(l) &&
    (!quickStart || index + 1 < quickStart.line)
  )
    fail(`README:${index + 1} badges must sit below the Quick start`);
  if (l.includes("![](")) fail(`README:${index + 1} image has no alt text`);
});

// ── Identity: description, keywords, shared blocks ───────────────────────────
const description = package_.description ?? "";
if (
  description.length === 0 ||
  description.length > 160 ||
  !description.endsWith(".") ||
  description.includes(". ")
)
  fail(
    "package.json description must be one sentence of at most 160 characters",
  );
if (
  !Array.isArray(package_.keywords) ||
  new Set(package_.keywords).size !== package_.keywords.length ||
  package_.keywords.length < 8 ||
  package_.keywords.length > 12
)
  fail("package.json keywords must be 8 to 12 unique entries");
if (
  readmeLines[1] !== "" ||
  readmeLines[2] !== description ||
  readmeLines[3] !== ""
)
  fail("README line 3 (under the title) must be the package.json description");
const llmsLines = LLMS.split("\n");
if (
  llmsLines[0] !== `# ${package_.name}` ||
  llmsLines[2] !== `> ${description}`
)
  fail(
    'llms.txt must start with "# <name>", then "> <package.json description>"',
  );

const LINKS = [
  "",
  `- Docs and changelog: [oss.vllnt.com/packages/${NAME}](${OSS}/packages/${NAME}) · [release feed](${OSS}/packages/${NAME}/rss.xml)`,
  `- All @vllnt packages: [oss.vllnt.com](${OSS}) · [search packages and docs on index.vllnt.com](https://index.vllnt.com)`,
  `- Source and issues: [GitHub](${REPO}) · [issues](${REPO}/issues) · [npm](https://www.npmjs.com/package/${package_.name})`,
  "- Questions and updates: [Discord](https://bntvllnt.com/discord) · [X @bntvllnt](https://x.com/bntvllnt)",
  "- Company and author: [vllnt.com](https://vllnt.com) · [bntvllnt.com](https://bntvllnt.com) · [GitHub @bntvllnt](https://github.com/bntvllnt) · [LinkedIn](https://linkedin.com/in/bntvllnt)",
  "- Sponsor: [GitHub Sponsors](https://github.com/sponsors/bntvllnt)",
  "",
].join("\n");
if (section(README, "Links") !== LINKS)
  fail('README "## Links" must be exactly the shared vllnt Links list');
const FOOTER = `---\n\nPart of [vllnt open source](${OSS}) · [Package page](${OSS}/packages/${NAME}) · [vllnt.com](https://vllnt.com) · Built by [bntvllnt](https://bntvllnt.com)\n`;
if (!README.endsWith(FOOTER))
  fail(
    'README must end with the vllnt footer ("---" then "Part of [vllnt open source]...")',
  );
const ECOSYSTEM = [
  "## Ecosystem",
  "",
  `- [Package page](${OSS}/packages/${NAME})`,
  `- [Release feed](${OSS}/packages/${NAME}/rss.xml)`,
  `- [All @vllnt packages](${OSS}/llms.txt)`,
  "- [Search vllnt packages and docs](https://index.vllnt.com)",
  "- [vllnt](https://vllnt.com/llms.txt)",
  "- [Author](https://bntvllnt.com)",
  "",
].join("\n");
if (!LLMS.endsWith(ECOSYSTEM))
  fail("llms.txt must end with the vllnt Ecosystem block");
[
  "\n## When to use\n",
  "](./docs/API.md)",
  "](./docs/API.md#error-codes)",
].forEach((needle) => {
  if (!LLMS.includes(needle))
    fail(`llms.txt must contain ${JSON.stringify(needle)}`);
});

// Related packages: only @vllnt packages used in code (dependency or import).
const used = new Set(
  Object.keys({
    ...package_.dependencies,
    ...package_.peerDependencies,
  }).filter((n) => n.startsWith("@vllnt/")),
);
const tracked = execFileSync("git", ["ls-files"], {
  cwd: ROOT,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);
tracked
  .filter((f) => /^(src|example)\/.*\.[cm]?[jt]sx?$/.test(f))
  .forEach((file) => {
    [...read(file).matchAll(/\bfrom\s+["'](@vllnt\/[a-z0-9-]+)/g)].forEach(
      ([, name = ""]) => {
        used.add(name);
      },
    );
  });
used.delete(package_.name);
const related = section(README, "Related packages").trim();
if (used.size === 0 && !/^None\.[^\n]*$/.test(related))
  fail(
    'README "## Related packages" must be one "None. ..." line: no @vllnt package is used in code',
  );
used.forEach((name) => {
  if (!related.includes(`[\`${name}\`](${OSS}/packages/${name.slice(7)})`))
    fail(`README "## Related packages" must link ${name} to its package page`);
});

// ── Code blocks ──────────────────────────────────────────────────────────────
// These tags are the allowed ones. `ts` and `tsx` blocks are type-checked below;
// any other TypeScript spelling (`typescript`, `mts`, ...) is rejected instead of
// skipped unchecked.
const LANGUAGES = new Set(["bash", "ts", "tsx", "json", "text"]);
const allBlocks = DOCS.flatMap((file) => codeBlocks(read(file), file));
allBlocks.forEach((block) => {
  if (!block.exact)
    fail(
      `${block.file}:${block.line} code fence must be \`\`\` at column 0 (open and close)`,
    );
  if (!block.closed)
    fail(`${block.file}:${block.line} code block is not closed`);
  if (!block.lang)
    fail(`${block.file}:${block.line} code block has no language tag`);
  else if (!LANGUAGES.has(block.lang))
    fail(
      `${block.file}:${block.line} code block tag "${block.lang}" is not allowed; use one of ${[...LANGUAGES].join(", ")}`,
    );
});
// A TypeScript example tagged anything but `ts`/`tsx` (e.g. `text`) would skip
// the type-check, so a block that looks like TypeScript must carry one of them.
/** @param {string} code */
const looksLikeTypeScript = (code) =>
  /^\/\/ \S+\.(ts|tsx|mts)$/.test(code.split("\n")[0] ?? "") ||
  /^\s*import\b[^\n]*\bfrom\s+["']/m.test(code) ||
  /^\s*export\s+(const|function|default)\b/m.test(code);
allBlocks.forEach((block) => {
  if (!/^tsx?$/.test(block.lang) && looksLikeTypeScript(block.code))
    fail(
      `${block.file}:${block.line} code block looks like TypeScript but is tagged "${block.lang}"; tag it ts or tsx so it is type-checked`,
    );
});
const examples = allBlocks.filter(
  (b) =>
    (b.file === "README.md" || b.file === "docs/API.md") &&
    /^tsx?$/.test(b.lang),
);
/** The examples that start with their `// <path>` comment. @type {Example[]} */
const pathed = [];
examples.forEach((block) => {
  const where = `${block.file}:${block.line}`;
  if (
    /\.\.\.(?![\w$({[])/.test(block.code) ||
    /(\/\/|\/\*).*(\.\.\.|…)/.test(block.code)
  )
    fail(`${where} code block has a "..." gap`);
  const path = /^\/\/ (\S+\.tsx?)$/m.exec(block.code.split("\n")[0] ?? "")?.[1];
  if (path) pathed.push({ ...block, path });
  else fail(`${where} must start with a "// <path>.ts" comment`);
});

// ── Relative links and anchors ───────────────────────────────────────────────
DOCS.forEach((file) => {
  const markdown = read(file);
  const inFence = new Set(codeBlocks(markdown, file).flatMap((b) => b.fenced));
  const text = markdown
    .split("\n")
    .filter((_, index) => !inFence.has(index + 1))
    .join("\n");
  [...text.matchAll(/\]\(([^)\s]+)\)/g)].forEach(([, target = ""]) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return;
    const [path, hash] = target.split("#");
    const destination = path ? join(dirname(file), path) : file;
    if (!existsSync(join(ROOT, destination)))
      fail(`${file}: link ${target} does not resolve`);
    else if (hash !== undefined && !anchors(destination).has(hash))
      fail(`${file}: link ${target} has no heading #${hash}`);
  });
});

// ── Exports: TSDoc, README API table, docs/API.md heading ────────────────────
const apiTable = tableRows(section(README, "API"));
const apiAnchors = anchors("docs/API.md");
const ENTRIES = Object.keys(package_.exports).filter(
  (key) => key !== "./package.json" && !key.endsWith(".js"),
);
/** @type {ts.CompilerOptions} */
const COMPILER = {
  isolatedModules: true,
  jsx: ts.JsxEmit.ReactJSX,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  types: ["vite/client"],
};

/**
 * The directories between `file` and ROOT, nearest first.
 * @param {string} file
 * @returns {string[]}
 */
function ancestors(file) {
  const parent = dirname(file);
  return parent.startsWith(ROOT) && parent !== ROOT
    ? [parent, ...ancestors(parent)]
    : [];
}

/**
 * A compiler host over real files plus `virtual` (absolute path → text).
 * @param {Map<string, string>} virtual
 */
function programOf(virtual) {
  const host = ts.createCompilerHost(COMPILER);
  const { directoryExists, fileExists, getSourceFile, readFile } = host;
  const directories = new Set([...virtual.keys()].flatMap(ancestors));
  host.fileExists = (f) => virtual.has(f) || fileExists.call(host, f);
  host.readFile = (f) => virtual.get(f) ?? readFile.call(host, f);
  host.directoryExists = (d) =>
    directories.has(d) || (directoryExists?.call(host, d) ?? false);
  host.getSourceFile = (f, lang, ...rest) => {
    const text = virtual.get(f);
    return text === undefined
      ? getSourceFile.call(host, f, lang, ...rest)
      : ts.createSourceFile(f, text, lang);
  };
  return ts.createProgram([...virtual.keys()], COMPILER, host);
}

// The probe sits inside the package, so `@vllnt/<name>` resolves through the
// package.json `exports` self-reference: dist/ types (and src/test.ts for ./test).
const VIRTUAL = join(ROOT, ".docs-check");
const probeFile = join(VIRTUAL, "probe.ts");
const probe = programOf(
  new Map([
    [
      probeFile,
      ENTRIES.map(
        (key, index) =>
          `import * as e${index} from "${package_.name}${key.slice(1)}";`,
      ).join("\n"),
    ],
  ]),
);
const checker = probe.getTypeChecker();
/** @param {ts.Symbol} symbol */
const hasDocument = (symbol) =>
  ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim()
    .length > 0;
/** @param {string} row */
const rowLinks = (row) =>
  [...row.matchAll(/\]\(docs\/API\.md#([^)]+)\)/g)].map((m) => m[1] ?? "");
const imports =
  probe.getSourceFile(probeFile)?.statements.filter(ts.isImportDeclaration) ??
  [];

/**
 * Checks the TSDoc, docs/API.md heading and README row of one public method.
 * @param {string} name
 * @param {ts.Symbol} member
 */
function checkMethod(name, member) {
  const declaration = member.valueDeclaration;
  const hidden =
    declaration !== undefined &&
    (ts.getCombinedModifierFlags(declaration) &
      ts.ModifierFlags.NonPublicAccessibilityModifier) !==
      0;
  if (hidden || !(member.flags & ts.SymbolFlags.Method)) return;
  const method = member.getName();
  if (!hasDocument(member)) fail(`TSDoc summary missing: ${name}.${method}`);
  if (!apiAnchors.has(slug(method)))
    fail(
      `docs/API.md has no heading for ${name}.${method} (expected #${slug(method)})`,
    );
  const methodRow = apiTable.find((l) => l.includes(`[\`${method}(`));
  if (!methodRow)
    fail(`README "## API" table has no row for ${name}.${method}`);
  else if (!rowLinks(methodRow).includes(slug(method)))
    fail(
      `README "## API" row for ${name}.${method} must link docs/API.md#${slug(method)}`,
    );
}

/**
 * Checks the constructor TSDoc and every public method of class `name`.
 * @param {string} name
 * @param {ts.Symbol} symbol
 */
function checkClass(name, symbol) {
  const constructor_ = symbol.members?.get(ts.InternalSymbolName.Constructor);
  if (!constructor_ || !hasDocument(constructor_))
    fail(`TSDoc summary missing: ${name} constructor`);
  checker
    .getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol))
    .forEach((member) => {
      checkMethod(name, member);
    });
}

/**
 * Checks one export of `entry`: TSDoc, docs/API.md heading, README row, and for
 * a class its constructor and public methods.
 * @param {ts.Symbol} exported
 * @param {{ entry: string, generated: boolean, index: number }} where
 */
function checkExport(exported, where) {
  const { entry, generated, index } = where;
  const name = exported.getName();
  const label =
    name === "default" ? `${entry} default export` : `${name} (${entry})`;
  const symbol =
    exported.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(exported)
      : exported;
  if (!generated && !hasDocument(symbol))
    fail(`TSDoc summary missing: ${label}`);
  const row = apiTable.find((l) =>
    name === "default"
      ? l.includes("`default`") && l.includes(`\`${entry}\``)
      : l.includes(`[\`${name}\`]`) &&
        (index === 0 || l.includes(`\`${entry}\``)),
  );
  // One docs/API.md heading per export; the default export is named after
  // its entry subpath (`convex.config` -> `#convexconfig`).
  const anchor = slug(
    name === "default" ? (entry.split("/").at(-1) ?? entry) : name,
  );
  if (!apiAnchors.has(anchor))
    fail(`docs/API.md has no heading for ${label} (expected #${anchor})`);
  if (!row) fail(`README "## API" table has no row for ${label}`);
  else if (!rowLinks(row).includes(anchor))
    fail(`README "## API" row for ${label} must link docs/API.md#${anchor}`);
  if (symbol.flags & ts.SymbolFlags.Class) checkClass(name, symbol);
}

imports.forEach((statement, index) => {
  const entry = `${package_.name}${(ENTRIES[index] ?? "").slice(1)}`;
  const moduleSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
  if (!moduleSymbol) {
    fail(`cannot resolve ${entry} (is dist/ built?)`);
    return;
  }
  const file = moduleSymbol.valueDeclaration?.getSourceFile().fileName ?? "";
  const generated = file.includes("/_generated/");
  checker.getExportsOfModule(moduleSymbol).forEach((exported) => {
    checkExport(exported, { entry, generated, index });
  });
});
apiTable.forEach((row) => {
  rowLinks(row).forEach((anchor) => {
    if (!apiAnchors.has(anchor))
      fail(`README "## API" links docs/API.md#${anchor}, which does not exist`);
  });
});
if (!read("dist/client/index.d.ts").includes(`@see ${OSS}/packages/${NAME}`))
  fail(
    `dist/client/index.d.ts must carry "@see ${OSS}/packages/${NAME}" on the main export`,
  );

// ── Errors: every code, reason and literal message thrown in src/ ────────────
const errorsSection = section(README, "Errors and fixes");
const errorCells = tableRows(errorsSection).map((l) =>
  l.split(" | ").slice(0, 2).join(" | "),
);
const referenceErrors = section(API, "Error codes");
const sources = tracked.filter(
  (f) =>
    /^src\/.*\.tsx?$/.test(f) &&
    !/\.test\.tsx?$/.test(f) &&
    !f.includes("/_generated/"),
);
// Every `throw` statement in src/ (from the AST, so comments and `@throws` tags
// never count) must be `throw new X(...)` whose code, reason and message the
// README errors table documents. A throw the table cannot document goes in
// ALLOW, keyed by "<file>: <throw text, whitespace collapsed>", with a reason.
// Limit: errors raised without a `throw` statement (for example
// `Promise.reject(new ConvexError(...))`) are not detected; src/ has none today.
/** @type {Map<string, string>} */
const ALLOW = new Map([]);
const documented = errorCells.flatMap((cell) =>
  [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""),
);
/**
 * A string literal as itself; a template literal as a regex with `.+` per `${}`; else undefined.
 * @param {ts.Node | undefined} node
 * @returns {Literal | undefined}
 */
function literalOf(node) {
  if (node === undefined) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return { re: new RegExp(`^${escapeRe(node.text)}$`), text: node.text };
  if (ts.isTemplateExpression(node)) {
    const pattern = node.templateSpans.reduce(
      (out, span) => `${out}.+${escapeRe(span.literal.text)}`,
      escapeRe(node.head.text),
    );
    return { re: new RegExp(`^${pattern}$`), text: node.getText() };
  }
  return;
}

/**
 * @param {Literal | undefined} message
 * @param {string} missing - The problem to report when there is no literal message.
 * @returns {string[]}
 */
function messageProblems(message, missing) {
  if (!message) return [missing];
  return documented.some((d) => message.re.test(d))
    ? []
    : [`message ${message.text} is not in README "## Errors and fixes"`];
}

/** @param {Literal | undefined} code @returns {string[]} */
function codeProblems(code) {
  if (!code) return ["has no literal `code`"];
  return [
    ...(documented.includes(code.text)
      ? []
      : [`code ${code.text} is not in README "## Errors and fixes"`]),
    ...(referenceErrors.includes(`\`${code.text}\``)
      ? []
      : [`code ${code.text} is not in docs/API.md "## Error codes"`]),
  ];
}

/**
 * The problems with the `{ code, reason, message }` data of a thrown error.
 * @param {ts.ObjectLiteralExpression} argument
 * @param {ts.SourceFile} source
 * @returns {string[]}
 */
function dataProblems(argument, source) {
  /** @type {Record<string, ts.Expression>} */
  const fields = Object.fromEntries(
    argument.properties
      .filter(ts.isPropertyAssignment)
      .map((p) => [p.name.getText(source), p.initializer]),
  );
  const reason = literalOf(fields.reason);
  return [
    ...codeProblems(literalOf(fields.code)),
    ...(fields.reason && !reason ? ["has a non-literal `reason`"] : []),
    ...(reason && !documented.includes(`reason: "${reason.text}"`)
      ? [`reason: "${reason.text}" is not in README "## Errors and fixes"`]
      : []),
    ...messageProblems(
      literalOf(fields.message),
      "has no literal or template `message`",
    ),
  ];
}

/** @param {Throw} found @returns {string[]} */
function throwProblems({ node, source }) {
  const { expression } = node;
  const [argument] = ts.isNewExpression(expression)
    ? (expression.arguments ?? [])
    : [];
  if (!argument)
    return ["throws something other than `new X(<message or data>)`"];
  return ts.isObjectLiteralExpression(argument)
    ? dataProblems(argument, source)
    : messageProblems(
        literalOf(argument),
        "has a message that is not a literal or template",
      );
}

/** @type {Throw[]} */
const throws = sources.flatMap((file) => {
  const source = ts.createSourceFile(
    file,
    read(file),
    ts.ScriptTarget.ES2022,
    true,
  );
  /** @type {Throw[]} */
  const found = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isThrowStatement(node)) found.push({ file, node, source });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
});
throws.forEach((found) => {
  const key = `${found.file}: ${found.node.getText(found.source).replaceAll(/\s+/g, " ")}`;
  if (ALLOW.has(key)) return;
  throwProblems(found).forEach((problem) => {
    fail(
      `${key.slice(0, 160)}: ${problem} (document it, or add it to ALLOW with a reason)`,
    );
  });
});
if (throws.length === 0) fail("found no throw statements in src/");
const thrown = throws.length;

// ── README and docs/API.md examples type-check against dist/ ─────────────────
// Examples are placed at their `// <path>` inside a virtual host app; `convex/_generated`
// is stubbed from the example modules and the mounts in the `convex.config.ts` examples.
/** @type {Map<string, string>} */
const host = new Map();
/** @type {Placed[]} */
const placed = [];
pathed.forEach((block) => {
  const copies = placed.filter((p) => p.path === block.path).length;
  const path =
    copies === 0 ? block.path : block.path.replace(/(\.tsx?)$/, `.${copies}$1`);
  placed.push({ ...block, at: path, path: block.path });
  host.set(join(VIRTUAL, path), `${block.code}\n`);
});
const component = /defineComponent\(\s*"([^"]+)"/.exec(
  read("src/component/convex.config.ts"),
)?.[1];
const mounts = new Set(
  placed
    .filter((b) => b.path.endsWith("convex.config.ts"))
    .flatMap((b) => [
      ...b.code.matchAll(
        /app\.use\(\s*\w+\s*(?:,\s*\{\s*name:\s*"([^"]+)"\s*\})?\s*\)/g,
      ),
    ])
    .map((m) => m[1] ?? component ?? ""),
);
const modules = [...new Set(placed.map((b) => b.at))].filter(
  (p) =>
    /^convex\/[^/]+\.ts$/.test(p) && !/convex\.config|\.test\.|schema/.test(p),
);
/** @param {string} p */
const moduleName = (p) => p.slice("convex/".length, -".ts".length);
/** @type {Record<string, string>} */
const stubs = {
  "convex/_generated/api.ts": [
    `import type { ComponentApi } from "${package_.name}/_generated/component";`,
    'import { anyApi, componentsGeneric, type ApiFromModules, type FilterApi, type FunctionReference } from "convex/server";',
    ...modules.map(
      (p, index) => `import type * as m${index} from "../${moduleName(p)}.js";`,
    ),
    `type FullApi = ApiFromModules<{ ${modules.map((p, index) => `"${moduleName(p)}": typeof m${index};`).join(" ")} }>;`,
    'export const api = anyApi as unknown as FilterApi<FullApi, FunctionReference<"query" | "mutation" | "action", "public">>;',
    'export const internal = anyApi as unknown as FilterApi<FullApi, FunctionReference<"query" | "mutation" | "action", "internal">>;',
    `export const components = componentsGeneric() as unknown as { ${[...mounts].map((m) => `"${m}": ComponentApi;`).join(" ")} };`,
  ].join("\n"),
  "convex/_generated/server.ts": [
    'import { internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, type DataModelFromSchemaDefinition, type MutationBuilder, type QueryBuilder } from "convex/server";',
    'import type schema from "../schema.js";',
    "type DataModel = DataModelFromSchemaDefinition<typeof schema>;",
    'export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;',
    'export const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;',
    'export const query = queryGeneric as QueryBuilder<DataModel, "public">;',
    'export const internalQuery = internalQueryGeneric as QueryBuilder<DataModel, "internal">;',
  ].join("\n"),
  "convex/schema.ts":
    'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
};
Object.entries(stubs).forEach(([path, code]) => {
  if (!host.has(join(VIRTUAL, path)))
    host.set(join(VIRTUAL, path), `${code}\n`);
});
const typed = programOf(host);
ts.getPreEmitDiagnostics(typed).forEach((diagnostic) => {
  const file = diagnostic.file?.fileName ?? "";
  const block = placed.find((b) => join(VIRTUAL, b.at) === file);
  const at =
    diagnostic.file && diagnostic.start !== undefined
      ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line
      : 0;
  const where = block
    ? `${block.file}:${block.line + 1 + at}`
    : relative(ROOT, file) || "tsc";
  fail(
    `${where}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
  );
});

// ── No retired domain in shipped or tracked files ────────────────────────────
const RETIRED = ["vllnt", "ai"].join(".");
/** @type {[{ files: { path: string }[] }]} */
const [pack] = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }),
);
const packed = pack.files.map((f) => f.path);
/** @param {string} directory */
const listFiles = (directory) =>
  readdirSync(join(ROOT, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
new Set([...packed, ...tracked, ...listFiles("dist")]).forEach((file) => {
  if (
    existsSync(join(ROOT, file)) &&
    read(file).toLowerCase().includes(RETIRED)
  )
    fail(`${file} mentions ${RETIRED}; use the vllnt.com URL`);
});

if (errors.length > 0) {
  errors.forEach((message) => {
    console.error(`FAIL ${message}`);
  });
  process.exitCode = 1;
} else
  console.info(
    `OK    docs: ${SECTIONS.length} README sections in order, ${allBlocks.length} code blocks tagged, ${placed.length} examples type-check against dist/, ${thrown} throw statements in src/ documented`,
  );
