#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { API, type Diagnostic, formatDiagnosticsWithColorAndContext } from "typescript/sync";

const cwd = process.cwd();
const isCI = process.env.GITHUB_ACTIONS === `true`;

/**
 * Colors are enabled for interactive terminals only, unless overridden.
 * NO_COLOR and FORCE_COLOR follow the de-facto standard of the ecosystem.
 */
const useColor = (() => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR !== undefined) return process.env.FORCE_COLOR !== `0`;
  return Boolean(process.stdout.isTTY);
})();

/** Parse --project flag, default to tsconfig.json */
const projectArgIndex = process.argv.indexOf(`--project`);
const tsconfigName = projectArgIndex !== -1 ? process.argv[projectArgIndex + 1] : `tsconfig.json`;

if (!tsconfigName) {
  console.error(`Missing value for --project`);
  process.exit(1);
}

/**
 * Resolve the tsconfig: an explicit path or directory wins, otherwise the
 * name is searched for in the current directory and its ancestors.
 */
function findConfigFile(name: string): string | undefined {
  const resolved = path.resolve(cwd, name);
  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    return stat.isDirectory() ? path.join(resolved, `tsconfig.json`) : resolved;
  }

  const baseName = path.basename(name);
  let dir = cwd;
  while (true) {
    const candidate = path.join(dir, baseName);
    if (fs.existsSync(candidate)) return candidate;

    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const configPath = findConfigFile(tsconfigName);
if (!configPath) {
  console.error(`Could not find ${tsconfigName} in ${cwd}`);
  process.exit(1);
}

/**
 * The API spawns the native compiler as a child process, so it must be closed
 * explicitly or the process will not exit.
 */
const api = new API({ cwd });

function exit(code: number): never {
  api.close();
  process.exit(code);
}

const snapshot = api.createSnapshot({ openProjects: [configPath] });
const project = snapshot.getConfiguredProject(configPath);
if (!project) {
  console.error(`Could not load project from ${configPath}`);
  exit(1);
}

/**
 * Equivalent of the pre-emit diagnostics: everything that would be reported by
 * `tsc --noEmit`. Suggestions are deliberately excluded.
 */
const program = project.program;
const diagnostics = [
  ...program.getConfigFileParsingDiagnostics(),
  ...program.getProgramDiagnostics(),
  ...program.getGlobalDiagnostics(),
  ...program.getSyntacticDiagnostics(),
  ...program.getSemanticDiagnostics(),
];

/**
 * Filter: keep only diagnostics from files inside cwd.
 * Use cwd + path.sep to avoid /packages/api matching /packages/api-chat.
 * Diagnostics without a file (global/config errors) are always kept.
 */
const cwdPrefix = cwd + path.sep;
const filtered = diagnostics.filter((d) => {
  if (!d.fileName) return true;
  return path.resolve(d.fileName).startsWith(cwdPrefix);
});

const externalCount = diagnostics.length - filtered.length;

/** Flatten a diagnostic and its nested message chain onto one line. */
function flattenMessage(diagnostic: Diagnostic): string {
  const parts = [diagnostic.text];
  for (const child of diagnostic.messageChain ?? []) {
    parts.push(flattenMessage(child));
  }
  return parts.join(` `);
}

/**
 * The compiler's formatter always writes ANSI colors, so they are stripped
 * afterwards when colors are disabled.
 */
function formatDiagnostics(diagnostics: ReadonlyArray<Diagnostic>): string {
  const output = formatDiagnosticsWithColorAndContext(diagnostics, api);
  return useColor ? output : stripVTControlCharacters(output);
}

if (filtered.length > 0) {
  if (isCI) {
    for (const d of filtered) {
      const message = flattenMessage(d);
      const sourceFile = d.fileName ? program.getSourceFile(d.fileName) : undefined;

      if (sourceFile && d.fileName) {
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(d.pos);
        const relPath = path.relative(cwd, d.fileName);
        console.log(
          `::error file=${relPath},line=${line + 1},col=${character + 1}::TS${d.code}: ${message}`,
        );
      } else {
        console.log(`::error ::TS${d.code}: ${message}`);
      }
    }
  }

  console.log(formatDiagnostics(filtered));

  const parts = [`Found ${filtered.length} error(s)`];
  if (externalCount > 0) {
    parts.push(`(${externalCount} external error(s) filtered)`);
  }
  console.log(parts.join(` `));
  exit(1);
}

if (externalCount > 0) {
  console.log(
    `No errors in current package. ${externalCount} external error(s) filtered from dependencies.`,
  );
} else {
  console.log(`No errors found.`);
}

exit(0);
