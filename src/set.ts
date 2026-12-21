// envhound set / unset / path add / path remove: plan the file changes, then check
// them against a fresh trace once written.
import { join } from "node:path";
import { chain, pathEntries } from "./analyze.ts";
import { parseDotenv, serializeDotenv, setKey, unsetKey } from "./dotenv.ts";
import { type FileChange, readIfExists } from "./edit.ts";
import { holdsSecret, tilde, where } from "./format.ts";
import {
  addPath,
  dqDir,
  HEADER,
  HOOK,
  hasHook,
  type Locations,
  loginFile,
  parseManaged,
  removePath,
  serializeManaged,
  setVar,
  unsetVar,
  zshLoginFile,
} from "./managed.ts";
import type { Assignment, Trace } from "./model.ts";
import { shellQuote } from "./quote.ts";

export type EditOp =
  /** `file`: a .env file to edit instead of the shell */
  /** `machine`: Windows, the machine's own value is edited, for every user */
  | {
      kind: "set";
      name: string;
      value: string;
      file?: string;
      machine?: boolean;
    }
  | { kind: "unset"; name: string; file?: string }
  | { kind: "path-add"; dir: string; position: "front" | "back" }
  /** `duplicate`: remove only the copies after the first, which stays (the editor's d on a duplicate) */
  | { kind: "path-remove"; dir: string; duplicate?: boolean };

/** PATH is changed with path add/remove only. Windows variable names ignore case, so there Path is PATH too. */
export const isPathName = (name: string, windows: boolean) =>
  (windows ? name.toUpperCase() : name) === "PATH";

export interface Plan {
  changes: FileChange[];
  /** Things to know before confirming. */
  notes: string[];
}

const fromEnvhound = (a: Assignment, loc: Locations) =>
  a.at.file === loc.managed;

/** The file that gets the line loading envhound's file: the login file of the shell traced. */
export function hookFile(trace: Trace, home: string): string {
  if (trace.shell !== "zsh") return loginFile(home);
  // ZDOTDIR as zsh has it when it reads .zprofile: set by ~/.zshenv, or inherited
  return zshLoginFile(
    home,
    chain(trace, "ZDOTDIR").at(-1)?.result ?? trace.initial.ZDOTDIR,
  );
}

export function planShell(ops: EditOp[], loc: Locations, trace: Trace): Plan {
  const before = readIfExists(loc.managed);
  let lines = parseManaged(before ?? HEADER, loc.home);
  const notes: string[] = [];
  const bashrc = join(loc.home, ".bashrc");
  const login = hookFile(trace, loc.home);
  // zsh: ~/.zshrc and ~/.zlogin run after ~/.zprofile, so their lines win over envhound's
  const runsAfter = (a: Assignment) =>
    trace.afterLogin !== undefined &&
    trace.assignments.indexOf(a) >= trace.afterLogin;
  const others = (name: string) =>
    chain(trace, name).filter((a) => !fromEnvhound(a, loc));
  const at = (as: Assignment[]) =>
    [...new Set(as.map((a) => where(a, loc.home)))].join(", ");

  for (const op of ops) {
    switch (op.kind) {
      case "set": {
        lines = setVar(lines, op.name, op.value);
        const elsewhere = others(op.name);
        const later = elsewhere.filter(runsAfter);
        if (later.length)
          notes.push(
            `${op.name} is also set at ${at(later)}, which runs after ${tilde(login, loc.home)} and wins: remove that line or change it there`,
          );
        else if (elsewhere.length)
          notes.push(
            `${op.name} is also set at ${at(elsewhere)}; envhound's line runs last, so it wins in login shells`,
          );
        if (elsewhere.some((a) => a.at.file === bashrc))
          notes.push(
            `~/.bashrc runs again in every non-login shell and will set ${op.name} back there; consider removing that line`,
          );
        break;
      }
      case "unset": {
        if (!lines.some((l) => l.kind === "var" && l.name === op.name))
          notes.push(`${op.name} is not set by envhound`);
        lines = unsetVar(lines, op.name);
        const elsewhere = others(op.name);
        if (elsewhere.length)
          notes.push(
            `${op.name} is still set at ${at(elsewhere)}; envhound only edits its own file, remove that line yourself`,
          );
        break;
      }
      case "path-add":
        lines = addPath(lines, op.dir, op.position, loc.home);
        break;
      case "path-remove": {
        if (!lines.some((l) => l.kind === "path" && l.dir === op.dir))
          notes.push(`${op.dir} is not added by envhound`);
        lines = removePath(lines, op.dir);
        const entry = pathEntries(trace, trace.final.PATH ?? "").find(
          (e) => e.dir === op.dir && e.addedBy && !fromEnvhound(e.addedBy, loc),
        );
        // removing a duplicate: the other copy is meant to stay
        if (entry && !op.duplicate)
          notes.push(
            `${op.dir} is also added at ${where(entry.addedBy!, loc.home)}; remove that line yourself`,
          );
        break;
      }
    }
  }

  const changes: FileChange[] = [];
  const after = serializeManaged(lines);
  if (after !== before)
    changes.push({ path: loc.managed, before, after, mode: 0o600 });
  // already loaded when its lines show up in the trace, maybe from a file the user chose
  const loaded = trace.assignments.some((a) => fromEnvhound(a, loc));
  if (changes.length && !loaded) {
    const text = readIfExists(login);
    if (!hasHook(text ?? "")) {
      const sep = text && !text.endsWith("\n") ? "\n" : "";
      changes.push({
        path: login,
        before: text,
        after: (text ?? "") + sep + HOOK,
      });
    }
  }
  return { changes, notes };
}

export function planDotenv(
  ops: EditOp[],
  file: string,
  env: Record<string, string | undefined>,
): Plan {
  const before = readIfExists(file);
  let doc = parseDotenv(before ?? "");
  const notes: string[] = [];
  for (const op of ops) {
    if (op.kind === "set") {
      doc = setKey(doc, op.name, op.value);
      const current = env[op.name];
      if (current !== undefined && current !== op.value)
        notes.push(
          `your shell already has ${op.name} with another value; loaders such as dotenv keep the shell's value`,
        );
    } else if (op.kind === "unset") {
      if (!doc.lines.some((l) => l.kind === "entry" && l.key === op.name))
        notes.push(`${op.name} is not in this file`);
      doc = unsetKey(doc, op.name);
    } else {
      throw new Error(
        "PATH changes only apply to the shell, not to a .env file",
      );
    }
  }
  const after = serializeDotenv(doc);
  return {
    changes: after === (before ?? "") ? [] : [{ path: file, before, after }],
    notes,
  };
}

export interface Check {
  ok: boolean;
  message: string;
}

/**
 * Compare the ops against a fresh trace taken after writing. `fresh` names what was traced, e.g.
 * "a fresh bash login shell" when the user's login shell is another one.
 */
export function verify(
  ops: EditOp[],
  trace: Trace,
  loc: Locations,
  fresh = "a fresh login shell",
): Check[] {
  const later = (name: string) => {
    const c = chain(trace, name);
    const ours = c.findLastIndex((a) => fromEnvhound(a, loc));
    return c.slice(ours + 1).map((a) => where(a, loc.home));
  };
  const path = (trace.final.PATH ?? "").split(":");
  return ops.map((op): Check => {
    switch (op.kind) {
      case "set": {
        if (trace.final[op.name] === op.value)
          return { ok: true, message: `${fresh} now gets ${op.name}` };
        const l = later(op.name);
        return {
          ok: false,
          message: `${fresh} does not get ${op.name}${l.length ? `: ${l.join(", ")} sets it again after envhound` : ""}`,
        };
      }
      case "unset":
        if (trace.final[op.name] === undefined)
          return {
            ok: true,
            message: `${op.name} is no longer set in ${fresh}`,
          };
        return {
          ok: false,
          message: `${op.name} is still set in ${fresh} (envhound blame ${op.name} shows where)`,
        };
      case "path-add":
        return path.includes(op.dir)
          ? { ok: true, message: `${op.dir} is now in PATH for ${fresh}` }
          : {
              ok: false,
              message: `${op.dir} is not in PATH of ${fresh} (envhound blame PATH shows why)`,
            };
      case "path-remove":
        if (op.duplicate)
          return path.filter((d) => d === op.dir).length > 1
            ? {
                ok: false,
                message: `${op.dir} is still in PATH more than once (envhound path shows who adds it)`,
              }
            : {
                ok: true,
                message: `${op.dir} is in PATH once for ${fresh}`,
              };
        return path.includes(op.dir)
          ? {
              ok: false,
              message: `${op.dir} is still in PATH (envhound path shows who adds it)`,
            }
          : {
              ok: true,
              message: `${op.dir} is no longer in PATH for ${fresh}`,
            };
    }
  });
}

/**
 * Commands that make the same change in the current shell, which envhound cannot reach. Secret values
 * are left out unless `showSecrets`; directories under `home` are written with $HOME.
 */
export function currentShellCommands(
  ops: EditOp[],
  showSecrets = false,
  home = "",
): string[] {
  return ops.flatMap((op) => {
    switch (op.kind) {
      case "set":
        if (!showSecrets && holdsSecret(op.name, op.value))
          return [
            `# export ${op.name}=…  (value hidden; --show-secrets prints this command)`,
          ];
        return [`export ${op.name}=${shellQuote(op.value)}`];
      case "unset":
        return [`unset ${op.name}`];
      case "path-add":
        return [
          op.position === "front"
            ? `export PATH="${dqDir(op.dir, home)}:$PATH"`
            : `export PATH="$PATH:${dqDir(op.dir, home)}"`,
        ];
      case "path-remove":
        return [];
    }
  });
}
