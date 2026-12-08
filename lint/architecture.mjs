// Architecture rules for `npm run lint:arch` (scripts/lint-arch.mjs). Each
// rule encodes one mechanical sentence from CLAUDE.md or docs/ARCHITECTURE.md,
// quoted in `doc`.
//
// Rule shapes: `imports` (forbidden module specifiers), `calls` (forbidden
// function calls), `pattern` (regex over code with comments blanked),
// `require` (a file matching `files` must contain the regex), `path` (a file
// matching `files` must not exist), `check` (custom). `files` / `exclude` are
// globs from the repo root.

const RUNTIME = ["src/**/*.{ts,tsx}", "apps/**/*.ts"];
const TESTS = ["**/*.test.ts", "**/*.test.tsx"];
const APPEND_ONLY = [
  "usageLedgerEntries",
  "x402PaymentReceipts",
  "x402ReceiptJobLinks",
  "x402PaymentRetentions",
  "auditEvents",
  "adminAuditLog",
];
// The same tables as Postgres names, for raw SQL: camelCase to snake_case.
const APPEND_ONLY_SQL = APPEND_ONLY.map((t) => t.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()));
const APPEND_ONLY_MUTATIONS = [
  // db.update(schema.table) / db.delete(table)
  new RegExp(`\\.(update|delete)\\(\\s*(?:\\w+\\.)?(${APPEND_ONLY.join("|")})\\b`, "g"),
  // an upsert is an update: db.insert(schema.table)...onConflictDoUpdate(...) in one statement
  new RegExp(
    `\\.insert\\(\\s*(?:\\w+\\.)?(${APPEND_ONLY.join("|")})\\b[^;]*?\\.onConflictDoUpdate\\(`,
    "g",
  ),
  // raw SQL: UPDATE table / DELETE FROM table
  new RegExp(`\\b(UPDATE|DELETE\\s+FROM)\\s+"?(${APPEND_ONLY_SQL.join("|")})\\b`, "gi"),
];

// Icon libraries other than Jiggicons, and the banned sparkle and lightning
// names and emoji (the emoji are built from code points so this file passes).
const ICON_LIBRARIES =
  /^(lucide(-react(-native)?)?|lucide-static|@tabler\/icons(-[a-z]+)?|@phosphor-icons\/[a-z-]+|react-icons(\/.*)?|@heroicons\/.+|@hugeicons\/.+|hugeicons-react|@radix-ui\/react-icons|@expo\/vector-icons(\/.*)?|@keyline-icons\/.+|@remixicon\/.+|remixicon)$/;
const BANNED_ICON = /sparkle|magic|wand|lightning|zap|flash|thunder|bolt/i;
const BANNED_EMOJI = [0x2728, 0x26a1, 0x1fa84, 0x1f31f, 0x1f4ab].map((c) =>
  String.fromCodePoint(c),
);

const config = {
  rules: [
    {
      id: "no-dots",
      doc: 'CLAUDE.md, Engineering rules: "No dots or pulsing dots. The only acceptable dot shows whether a human is online (and when they were last online). Use a word, a count, or nothing."',
      files: ["src/**/*.{tsx,css}"],
      // Human presence is the one allowed dot, and never for an agent.
      exclude: [...TESTS],
      pattern: /(?![^"`\n]*(?:transition-transform|translate-x))(?<![\w-])(?:size-(?:0\.5|0\.75|1|1\.5|2|2\.5|3)|h-(?:1|1\.5|2|2\.5|3) w-(?:1|1\.5|2|2\.5|3))(?![\w./-])[^"`\n]*\brounded-full\b|\brounded-full\b[^"`\n]*(?<![\w-])size-(?:0\.5|0\.75|1|1\.5|2|2\.5|3)(?![\w./-])|animate-ping/,
      message: "dots are for human presence only; use a word, a count, or nothing",
    },
    {
      id: "no-prisma",
      doc: 'CLAUDE.md, Engineering rules: "Drizzle ORM for schema + migrations (no Prisma in this repo)."',
      files: [...RUNTIME, "scripts/**/*.{ts,mjs,js}", "**/schema.prisma", "package.json"],
      exclude: ["scripts/lint-arch.mjs"],
      imports: [/^(@prisma\/.*|prisma(\/.*)?)$/],
      check: (file, { source }) => {
        if (file.endsWith("schema.prisma"))
          return [{ line: 1, message: "no Prisma schema; Drizzle owns the schema" }];
        if (file !== "package.json") return [];
        const pkg = JSON.parse(source(file));
        return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
          .filter((d) => d === "prisma" || d.startsWith("@prisma/"))
          .map((d) => ({ line: 1, message: `dependency ${d}: Drizzle is the ORM` }));
      },
      message: "Drizzle is the ORM",
    },
    {
      id: "code-execution-only-in-sandbox",
      doc: 'CLAUDE.md, Engineering rules: "Never execute arbitrary untrusted code inside a Next.js request handler. Use the `SandboxRuntime` port - including in local dev." docs/ARCHITECTURE.md section 10: "The `SandboxRuntime` port is always used; \'run code inline\' is never a valid adapter, not even in dev."',
      files: RUNTIME,
      exclude: ["src/server/sandbox/**", ...TESTS],
      imports: [/^(node:)?(child_process|vm|worker_threads)$/, /^(isolated-vm|vm2|execa)$/],
      message:
        "processes and code evaluation belong to the SandboxRuntime adapters in src/server/sandbox",
    },
    {
      id: "no-inline-eval",
      doc: 'docs/ARCHITECTURE.md section 10: "\'run code inline\' is never a valid adapter, not even in dev." Section 1.2: "Request handlers authorize, validate, persist, and enqueue. They never run untrusted code."',
      files: RUNTIME,
      exclude: TESTS,
      calls: ["eval", "Function"],
      check: (file, { code, lineOf }) =>
        [...code(file).matchAll(/\bnew\s+Function\s*\(/g)].map((m) => ({
          line: lineOf(code(file), m.index),
          message: "no new Function(); run code in the sandbox",
        })),
      message: "no inline code evaluation; run code in the sandbox",
    },
    {
      id: "money-columns-are-integer-minor-units",
      doc: 'CLAUDE.md, Data & money rules: "Money is integer **minor units** + currency code. **Floating point is banned** for monetary math." docs/ARCHITECTURE.md section 3: "Money stored as integer minor units + ISO currency code (never floats)."',
      files: ["src/lib/db/schema/**/*.ts"],
      exclude: ["src/lib/db/schema/_shared.ts"],
      check: (file, { code, lineOf }) => {
        const text = code(file);
        const hits = [];
        for (const m of text.matchAll(/^\s*(\w*Minor\w*)\s*:(?!\s*amountMinorColumn\()/gm))
          hits.push({
            line: lineOf(text, m.index),
            message: `${m[1]} must be amountMinorColumn() (bigint minor units)`,
          });
        for (const m of text.matchAll(/\b(real|doublePrecision)\s*\(/g))
          hits.push({
            line: lineOf(text, m.index),
            message: `${m[1]}() is a float column; money is amountMinorColumn()`,
          });
        return hits;
      },
    },
    {
      id: "money-no-float-parsing",
      doc: 'CLAUDE.md, Data & money rules: "Floating point is banned for monetary math."',
      files: [
        "src/lib/money*.ts",
        "src/server/billing/**/*.ts",
        "src/server/payments/**/*.ts",
        "src/modules/billing/**/*.ts",
      ],
      exclude: TESTS,
      member: true,
      calls: ["parseFloat", "Number.parseFloat"],
      message: "parse money with src/lib/money (integer minor units)",
    },
    {
      id: "ledgers-are-append-only",
      doc: 'CLAUDE.md, Data & money rules: "Ledger, receipts, audit, and event tables are **append-only**." docs/ARCHITECTURE.md section 3: "Ledger / audit / receipt tables are **append-only** (no UPDATE/DELETE)."',
      files: [...RUNTIME, "scripts/**/*.ts"],
      exclude: TESTS,
      check: (file, { code, lineOf }) => {
        const text = code(file);
        return APPEND_ONLY_MUTATIONS.flatMap((re) =>
          [...text.matchAll(re)].map((m) => ({ line: lineOf(text, m.index) })),
        );
      },
      message: "append a compensating row instead of updating or deleting",
    },
    {
      id: "local-adapters-are-labelled",
      doc: 'CLAUDE.md: "No toy placeholder architecture unless explicitly marked `// LOCAL DEV ADAPTER`." docs/ARCHITECTURE.md section 10: "Local adapters are explicitly labeled `// LOCAL DEV ADAPTER`".',
      files: ["src/server/**/{local,mock}*.ts", "src/**/adapters/local/**/*.ts"],
      exclude: TESTS,
      require: /LOCAL DEV ADAPTER/,
      message: "label the local or mock adapter with // LOCAL DEV ADAPTER",
    },
    {
      id: "worker-is-not-nextjs",
      doc: 'docs/ARCHITECTURE.md section 2: "worker/  # standalone worker process (NOT Next.js)". CLAUDE.md, Layout: "the worker under `src/worker/` (not Next.js)."',
      files: ["apps/worker/**/*.ts", "src/worker/**/*.ts"],
      imports: [/^next(\/.*)?$/],
      message: "the worker is a plain Node process; keep Next.js out of it",
    },
    {
      id: "icons-are-jiggicons",
      doc: 'CLAUDE.md, Engineering rules: "Icons are Jiggicons ... No other icon library, and no sparkle or lightning icons or emoji."',
      files: [
        "src/**/*.{ts,tsx,js,jsx,css}",
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "package.json",
        "jiggicons.icons.json",
      ],
      exclude: ["src/components/jiggicons/**"],
      imports: [ICON_LIBRARIES],
      check: (file, { source, lineOf }) => {
        const text = source(file);
        const hits = [];
        if (file === "package.json") {
          const pkg = JSON.parse(text);
          for (const d of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }))
            if (ICON_LIBRARIES.test(d))
              hits.push({ line: 1, message: `dependency ${d}: icons are Jiggicons` });
          return hits;
        }
        if (file === "jiggicons.icons.json") {
          for (const id of JSON.parse(text).icons)
            if (BANNED_ICON.test(id))
              hits.push({ line: 1, message: `${id}: sparkle and lightning icons are banned` });
          return hits;
        }
        for (const m of text.matchAll(
          /(?:import|export)\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']([^"']*jiggicons[^"']*)["']/g,
        ))
          for (const name of m[1].split(/[\s,]+/).filter((n) => n && n !== "as" && n !== "type"))
            if (BANNED_ICON.test(name))
              hits.push({
                line: lineOf(text, m.index),
                message: `${name}: sparkle and lightning icons are banned`,
              });
        for (const m of text.matchAll(/["']([^"']*jiggicons[^"']*)["']/g))
          if (BANNED_ICON.test(m[1]))
            hits.push({
              line: lineOf(text, m.index),
              message: `${m[1]}: sparkle and lightning icons are banned`,
            });
        for (const e of BANNED_EMOJI)
          for (let i = text.indexOf(e); i !== -1; i = text.indexOf(e, i + 1))
            hits.push({ line: lineOf(text, i), message: "sparkle and lightning emoji are banned" });
        return hits;
      },
      message: "icons are Jiggicons (src/components/jiggicons, built from jiggicons.icons.json)",
    },
    {
      id: "config-through-env-module",
      doc: 'CLAUDE.md, Engineering rules: "No hardcoded secrets. Config is Zod-validated at boot and fails fast." docs/ARCHITECTURE.md section 10: "Config is loaded and Zod-validated at startup; missing required secrets fail fast."',
      files: RUNTIME,
      exclude: ["src/lib/env.ts", ...TESTS],
      pattern: /process\.env(?!\.NODE_ENV\b)\b/,
      message: "read configuration from the validated env in src/lib/env.ts",
    },
  ],
};

export default config;
