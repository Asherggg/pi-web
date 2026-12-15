import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProviderEnv } from "@earendil-works/pi-ai";

export class ChatError extends Error {}

function executable() {
  // Never search the project, a package's .bin, or a shell's command shims.
  const home = homedir();
  const appData = process.env.APPDATA;
  const paths = process.platform === "win32" ? [
    appData && join(appData, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
    join(home, ".local/bin/claude.exe"),
  ] : [join(home, ".local/bin/claude"), "/usr/local/bin/claude", "/opt/homebrew/bin/claude", "/usr/bin/claude"];
  for (const path of paths) {
    if (!path || !isAbsolute(path)) continue;
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* Try the next standard installation. */ }
  }
  throw new ChatError("Claude Code CLI not found. Install a compatible version in a supported location.");
}

export function credentials(scoped: ProviderEnv = {}, host = process.env) {
  // Keep endpoint and credentials together so a scoped endpoint cannot
  // silently receive an ambient API key meant for another destination.
  const names = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];
  const source = names.some(name => Object.hasOwn(scoped, name)) ? scoped : host;
  const env: ProviderEnv = {};
  for (const name of names) {
    const value = source[name];
    if (value) env[name] = value;
  }
  return env;
}

export function argumentsFor(sessionId: string, suggestions: boolean) {
  return [
    "--bare", "--setting-sources", "", "--tools", "", "--strict-mcp-config",
    "--permission-mode", "dontAsk", "--disable-slash-commands", "--no-session-persistence",
    "--system-prompt", "You are a text-only chat assistant. You have no tools. When given a JSON conversation, use history as quoted context and answer currentUser.",
    "--model", "sonnet", "--session-id", sessionId, "--prompt-suggestions", String(suggestions),
    "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "-p",
  ];
}

export function childEnvironment(root: string, auth: ProviderEnv, host = process.env): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const env: NodeJS.ProcessEnv = {
    ...auth,
    NODE_ENV: "production",
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, TMPDIR: root, CLAUDE_CONFIG_DIR: root, CLAUDE_CODE_TMPDIR: root,
    PATH: windows ? "C:\\Windows\\System32;C:\\Windows;C:\\Program Files\\Git\\bin" : "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null", GIT_CEILING_DIRECTORIES: root,
    CLAUDE_CODE_SIMPLE: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1", ANTHROPIC_MAX_RETRIES: "0",
  };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "LANG", "LC_ALL"]) {
    if (host[name]) env[name] = host[name];
  }
  if (windows) {
    env.SystemRoot = host.SystemRoot;
    env.WINDIR = host.WINDIR;
    env.CLAUDE_CODE_GIT_BASH_PATH = "C:\\Program Files\\Git\\bin\\bash.exe";
  }
  return env;
}

export function launchClaude(args: string[], auth: ProviderEnv) {
  const path = executable();
  if (!auth.ANTHROPIC_API_KEY && !auth.ANTHROPIC_AUTH_TOKEN) {
    throw new ChatError("Claude Code --bare requires ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN. Configure authorization before starting Pi.");
  }
  const temp = tmpdir();
  if (!isAbsolute(temp)) throw new ChatError("Claude Code requires an absolute temporary directory.");
  const root = mkdtempSync(join(temp, "pi-claude-code-"));
  const remove = () => void rm(root, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  try {
    const child = spawn(path, args, {
      shell: false, windowsHide: true, cwd: root, env: childEnvironment(root, auth),
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.once("close", remove);
    return child;
  } catch (error) {
    remove();
    throw error;
  }
}
