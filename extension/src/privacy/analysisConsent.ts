/** Explicit, session-only, endpoint-bound source transmission authorization. */
import * as vscode from "vscode";
import type { AgentType } from "../types";

// Keep the existing hosted default, but no analysis runs automatically by default.
export const DEFAULT_API_URL = "https://api-lemon-alpha-86.vercel.app";
type AnalysisMode = "file" | "selection" | "workspace" | "save";

export interface AnalysisSettings {
  readonly endpoint: string;
  readonly secret: string;
  readonly maxLines: number;
  readonly agents: readonly AgentType[];
  readonly triggerOnSave: boolean;
}

export interface AnalysisGrant {
  readonly mode: AnalysisMode;
  readonly settings: AnalysisSettings;
  readonly generation: number;
}

let generation = 0;
const permitted = new WeakMap<AnalysisGrant, ReadonlySet<string> | null>();
const transferred = new WeakMap<AnalysisGrant, Set<string>>();
let automatic: { generation: number; promise: Promise<AnalysisGrant | undefined> } | undefined;

export function resolveAnalysisEndpoint(raw: string): string {
  let endpoint: URL;
  try {
    const configured = new URL(raw);
    // Preserve the client's existing root /api/analyze API routing.
    if (configured.username || configured.password) throw new Error();
    endpoint = new URL("/api/analyze", configured);
  } catch {
    throw new Error("SentinelAI: Invalid analysis URL. Use an HTTP(S) URL without embedded credentials.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new Error("SentinelAI: Use HTTPS for remote analysis, or HTTP on literal localhost/loopback only.");
  }
  return endpoint.href;
}

export function readAnalysisSettings(): AnalysisSettings {
  const config = vscode.workspace.getConfiguration("sentinelai");
  const maxLines = config.get<number>("maxLines", 200);
  const agents = config.get<AgentType[]>("agents", ["security", "complexity", "smell"]);
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new Error("SentinelAI: maxLines must be a positive integer.");
  }
  if (!Array.isArray(agents) || !agents.length || agents.some(a => !["security", "complexity", "smell"].includes(a))) {
    throw new Error("SentinelAI: Select valid analysis agents.");
  }
  const secret = config.get<string>("apiSecret", "");
  if (typeof secret !== "string") throw new Error("SentinelAI: apiSecret must be a string.");
  return Object.freeze({
    endpoint: resolveAnalysisEndpoint(config.get<string>("apiUrl", DEFAULT_API_URL)),
    secret,
    maxLines,
    agents: Object.freeze([...agents]),
    triggerOnSave: config.get<boolean>("triggerOnSave", false) === true,
  });
}

export function saveEnabled(): boolean {
  return vscode.workspace.getConfiguration("sentinelai").get<boolean>("triggerOnSave", false) === true;
}

function equivalent(a: AnalysisSettings, b: AnalysisSettings): boolean {
  return a.endpoint === b.endpoint && a.secret === b.secret && a.maxLines === b.maxLines
    && a.triggerOnSave === b.triggerOnSave && a.agents.join(",") === b.agents.join(",");
}

/** Existing configured values are never overwritten. Changes revoke outstanding grants. */
export function revokeAnalysisConsent(): void {
  generation++;
  automatic = undefined;
}

export function describeAnalysisSettings(): string {
  try {
    const s = readAnalysisSettings();
    return `Endpoint: ${s.endpoint} | Save analysis: ${s.triggerOnSave ? "enabled; session consent required" : "OFF"} | Payload: code (file excerpt or selection), language, agents; authentication header if configured. A localhost server may also use external AI providers.`;
  } catch (error) {
    return error instanceof Error ? error.message : "SentinelAI: Invalid analysis settings.";
  }
}

export function assertAnalysisGrant(grant: AnalysisGrant, uri: string): void {
  const allowed = permitted.get(grant);
  if (allowed === undefined || grant.generation !== generation ||
      !vscode.workspace.isTrusted || !equivalent(grant.settings, readAnalysisSettings()) ||
      (grant.mode === "save" && !saveEnabled()) || (allowed !== null && !allowed.has(uri))) {
    throw new Error("SentinelAI: Analysis consent is no longer valid. No request sent; review settings and run analysis again.");
  }
}

/** Manual consent authorizes at most one network transfer per approved URI. */
export function consumeAnalysisGrant(grant: AnalysisGrant, uri: string): void {
  assertAnalysisGrant(grant, uri);
  if (grant.mode === "save") return;
  const used = transferred.get(grant);
  if (!used || used.has(uri)) {
    throw new Error("SentinelAI: This manual consent was already used; request analysis again.");
  }
  used.add(uri);
}

async function ask(mode: AnalysisMode, settings: AnalysisSettings, uris: readonly string[]): Promise<AnalysisGrant | undefined> {
  const currentGeneration = generation;
  const automaticMode = mode === "save";
  const scope = mode === "workspace" ? `${uris.length} selected workspace file(s), up to ${settings.maxLines} lines per file`
    : mode === "selection" ? "the selected editor text"
    : mode === "file" ? `the active file (up to ${settings.maxLines} lines)`
    : `supported saved files in this trusted window for this extension-host session, up to ${settings.maxLines} lines per file`;
  const action = automaticMode ? "Allow saves this session" : "Send for analysis";
  const choice = await vscode.window.showWarningMessage(
    "SentinelAI: Allow source-code transmission?",
    {
      modal: true,
      detail: `Destination: ${settings.endpoint}\n\nScope: ${scope}.\n\nRequests include source text, language, selected agents, and the optional API authentication header. Cached analysis may avoid a transfer. The backend can forward code to Groq/OpenRouter or other providers; even localhost is not necessarily offline. Only send code you are permitted to share. ${automaticMode ? "This permission expires on extension-host restart or relevant settings change. Turn off triggerOnSave to stop new automatic requests." : "This permission applies only to this requested analysis."}`,
    },
    action
  );
  if (choice !== action || generation !== currentGeneration || !vscode.workspace.isTrusted ||
      !equivalent(settings, readAnalysisSettings()) || (automaticMode && !saveEnabled())) return undefined;
  const grant: AnalysisGrant = Object.freeze({ mode, settings, generation: currentGeneration });
  permitted.set(grant, automaticMode ? null : new Set(uris));
  if (!automaticMode) transferred.set(grant, new Set());
  return grant;
}

export async function authorizeAnalysis(mode: AnalysisMode, uris: readonly string[]): Promise<AnalysisGrant | undefined> {
  if (!vscode.workspace.isTrusted) {
    if (mode !== "save") void vscode.window.showWarningMessage("SentinelAI: Analysis is disabled in untrusted workspaces.");
    return undefined;
  }
  let settings: AnalysisSettings;
  try { settings = readAnalysisSettings(); }
  catch (error) {
    if (mode !== "save") void vscode.window.showErrorMessage(error instanceof Error ? error.message : "Invalid analysis settings.");
    return undefined;
  }
  if (mode !== "save") return ask(mode, settings, uris).catch(() => undefined);
  if (!settings.triggerOnSave) return undefined;
  // A single prompt (including decline) per settings generation avoids prompting
  // on every save or racing multiple simultaneously queued saves.
  if (!automatic || automatic.generation !== generation) {
    automatic = { generation, promise: ask(mode, settings, []).catch(() => undefined) };
  }
  return automatic.promise;
}
