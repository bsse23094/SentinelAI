/**
 * Save Handler
 * Debounced onSave trigger that runs SentinelAI analysis automatically.
 * Uses an Output Channel for verbose logging (View → Output → SentinelAI).
 */


import * as vscode from "vscode";
import { extractFile } from "../extraction/codeExtractor";
import { analyzeCode } from "../api/client";
import { resultCache } from "../cache/resultCache";
import { updateDiagnostics } from "../providers/diagnosticProvider";
import { setLatestIssues } from "../providers/hoverProvider";
import { AnalysisGrant, assertAnalysisGrant, authorizeAnalysis, describeAnalysisSettings, revokeAnalysisConsent, saveEnabled } from "../privacy/analysisConsent";


// Track debounce timers per document URI
const debounceTimers = new Map<string, NodeJS.Timeout>();

// Visible output channel for debugging
let outputChannel: vscode.OutputChannel;

// Status bar
let statusBarItem: vscode.StatusBarItem;

// Show a "working" message the first time analysis succeeds
let hasShownFirstSuccess = false;

export function getOutputChannel(): vscode.OutputChannel {
  return outputChannel;
}

export function initSaveHandler(context: vscode.ExtensionContext): void {
  // Output channel — visible in View → Output → "SentinelAI"
  outputChannel = vscode.window.createOutputChannel("SentinelAI");
  context.subscriptions.push(outputChannel);

  outputChannel.appendLine("=== SentinelAI Output Channel initialized ===");
  outputChannel.appendLine(describeAnalysisSettings());

  // Status bar item
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.text = "$(shield) SentinelAI";
  statusBarItem.tooltip = "SentinelAI — Click to open summary";
  statusBarItem.command = "sentinelai.openSummary";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Watch for saves
  const disposable = vscode.workspace.onDidSaveTextDocument((document) => {
    const config = vscode.workspace.getConfiguration("sentinelai");
    const triggerOnSave = saveEnabled();

    if (!triggerOnSave) {
      outputChannel.appendLine("[Save] triggerOnSave is disabled — skipping.");
      return;
    }

    // ── Guard 1: Only process real on-disk files ──
    // Rejects untitled:, git:, output:, vscode-notebook-cell: etc.
    if (document.uri.scheme !== "file") {
      outputChannel.appendLine(`[Save] Skipping non-file URI scheme: ${document.uri.scheme}`);
      return;
    }

    // ── Guard 2: Reject VS Code internal / extension storage paths ──
    // Blackbox and other extensions create temp files in globalStorage that
    // trigger save events but disappear immediately → ENOENT.
    const filePath = document.fileName.replace(/\\/g, "/");
    const BLOCKED_PATH_SEGMENTS = [
      "globalStorage",       // extension temp files (Blackbox, etc.)
      "workspaceStorage",    // VS Code workspace state blobs
      "/Code/User/",         // VS Code user-data directory (non-project)
      "extensionStorage",    // generic extension storage
      ".vscode/extensions",  // installed extension bundles
    ];
    const blockedSegment = BLOCKED_PATH_SEGMENTS.find(seg => filePath.includes(seg));
    if (blockedSegment) {
      outputChannel.appendLine(`[Save] Blocked path (${blockedSegment}): ${document.fileName}`);
      return;
    }

    // ── Guard 3: Only supported languages ──
    const supportedLanguages = [
      "javascript", "typescript", "javascriptreact", "typescriptreact",
      "python", "java", "go", "rust", "c", "cpp", "csharp", "php", "ruby",
    ];

    if (!supportedLanguages.includes(document.languageId)) {
      outputChannel.appendLine(`[Save] Skipping unsupported language: ${document.languageId}`);
      return;
    }

    const debounceMs = config.get<number>("debounceMs", 2000);
    const uri = document.uri.toString();
    const fileName = document.fileName.split(/[\\/]/).pop() || document.fileName;

    outputChannel.appendLine(`[Save] ${fileName} saved (${document.languageId}) — debouncing ${debounceMs}ms`);
    statusBarItem.text = "$(clock) SentinelAI: queued...";

    // Clear existing timer
    const existing = debounceTimers.get(uri);
    if (existing) {
      clearTimeout(existing);
    }


    const savedVersion = document.version;
    const timer = setTimeout(async () => {
      debounceTimers.delete(uri);
      // Do not send unsaved edits or queued work after opt-out.
      if (!saveEnabled() || document.isClosed || document.isDirty || document.version !== savedVersion) {
        outputChannel.appendLine("[Save] Cancelled before consent; no request sent.");
        return;
      }
      const grant = await authorizeAnalysis("save", [uri]);
      if (!grant || !saveEnabled() || document.isClosed || document.isDirty || document.version !== savedVersion) {
        outputChannel.appendLine("[Save] No valid consent for this saved version; no request sent.");
        statusBarItem.text = "$(shield) SentinelAI";
        return;
      }
      try { await runAnalysis(document, undefined, 0, grant); }
      catch { outputChannel.appendLine("[Save] Analysis failed before completion."); }
    }, debounceMs);

    debounceTimers.set(uri, timer);
  });

  context.subscriptions.push(disposable);
  const cancelQueued = () => {
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
  };
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (!["apiUrl", "apiSecret", "triggerOnSave", "maxLines", "agents", "debounceMs", "excludePatterns", "maxWorkspaceFiles"]
      .some(key => event.affectsConfiguration(`sentinelai.${key}`))) return;
    cancelQueued();
    revokeAnalysisConsent();
    resultCache.clear();
    outputChannel.appendLine("[Privacy] Settings changed: pending save work and session consent revoked.");
    outputChannel.appendLine(describeAnalysisSettings());
    statusBarItem.text = "$(shield) SentinelAI";
  }));
  context.subscriptions.push({ dispose() { cancelQueued(); revokeAnalysisConsent(); } });
  outputChannel.appendLine("[Init] Save analysis is off unless explicitly enabled and session consent is granted.");
}

export async function runAnalysis(
  document: vscode.TextDocument,
  selectionCode?: string,
  startLineOffset: number = 0,
  authorization?: AnalysisGrant
): Promise<boolean> {
  const uri = document.uri.toString();
  const grant = authorization ?? await authorizeAnalysis(selectionCode === undefined ? "file" : "selection", [uri]);
  if (!grant) {
    outputChannel.appendLine("[Privacy] Analysis not authorized; no request sent.");
    return false;
  }
  try { assertAnalysisGrant(grant, uri); }
  catch {
    outputChannel.appendLine("[Privacy] Analysis consent expired; no request sent.");
    return false;
  }
  const { maxLines, endpoint } = grant.settings;
  const agents = [...grant.settings.agents];

  const fileName = document.fileName.split(/[\\/]/).pop() || document.fileName;

  // Extract code
  let code: string;
  let language: string;

  if (selectionCode !== undefined) {
    code = selectionCode;
    language = document.languageId;
    outputChannel.appendLine(`[Analysis] Running on SELECTION from ${fileName}`);
  } else {
    const extracted = extractFile(document, maxLines);
    code = extracted.code;
    language = extracted.language;
    startLineOffset = extracted.startLine;
    outputChannel.appendLine(`[Analysis] Running on FILE: ${fileName} (${document.lineCount} lines, lang=${language})`);
  }

  if (!code.trim()) {
    outputChannel.appendLine(`[Analysis] Skipping — file is empty`);
    return false;
  }

  // Check client-side cache
  const cached = resultCache.get(code, language, agents, endpoint);
  if (cached) {
    outputChannel.appendLine(`[Cache] HIT — ${cached.length} issues (skipping API call)`);
    updateDiagnostics(document, cached, startLineOffset);
    setLatestIssues(document.uri, cached.map(issue => ({ ...issue, line: issue.line + startLineOffset, endLine: issue.endLine + startLineOffset })));
    setStatusBarResult(cached.length, "cache", 0);
    return true;
  }

  // Show analyzing status
  outputChannel.appendLine(`[Privacy] POST ${endpoint} — ${code.split("\n").length} source line(s), ${Buffer.byteLength(code)} source bytes, language=${language}, agents=[${agents.join(", ")}], auth header=${grant.settings.secret ? "configured" : "none"}`);
  statusBarItem.text = "$(loading~spin) SentinelAI: analyzing...";
  statusBarItem.tooltip = "Running AI analysis...";

  const startTime = Date.now();

  try {
    const response = await analyzeCode({ code, language, analysisType: agents }, grant, uri);
    // Already sent requests cannot be recalled, but revoked results must not
    // repopulate a cache cleared after the endpoint/settings changed.
    assertAnalysisGrant(grant, uri);

    const elapsed = Date.now() - startTime;
    outputChannel.appendLine(`[API] Response received in ${elapsed}ms — model: ${response.model}`);
    outputChannel.appendLine(`[API] Issues found: ${response.issues.length}`);

    // Cache + update UI
    resultCache.set(code, language, agents, endpoint, response.issues);
    updateDiagnostics(document, response.issues, startLineOffset);
    setLatestIssues(document.uri, response.issues.map(issue => ({ ...issue, line: issue.line + startLineOffset, endLine: issue.endLine + startLineOffset })));
    setStatusBarResult(response.issues.length, response.model, response.latency);

    // Show a notification the FIRST time so user knows it's working
    if (!hasShownFirstSuccess) {
      hasShownFirstSuccess = true;
      const msg = response.issues.length > 0
        ? `SentinelAI found ${response.issues.length} issue(s) in ${fileName}. Check the Problems panel (Ctrl+Shift+M).`
        : `SentinelAI: No issues found in ${fileName} ✓`;
      vscode.window.showInformationMessage(msg, "Open Output").then((choice) => {
        if (choice === "Open Output") {
          outputChannel.show();
        }
      });
    }
    return true;

  } catch (error: unknown) {
    const elapsed = Date.now() - startTime;
    const message = error instanceof Error ? error.message : String(error);
    outputChannel.appendLine(`[ERROR] ${elapsed}ms — ${message}`);

    statusBarItem.text = "$(error) SentinelAI: error";
    statusBarItem.tooltip = message;

    // Always show error so it's not silent
    vscode.window.showErrorMessage(message, "Open Output", "Open Settings").then((choice) => {
      if (choice === "Open Output") { outputChannel.show(); }
      if (choice === "Open Settings") {
        vscode.commands.executeCommand("workbench.action.openSettings", "sentinelai");
      }
    });

    setTimeout(() => {
      statusBarItem.text = "$(shield) SentinelAI";
      statusBarItem.tooltip = "SentinelAI — Click to open summary";
    }, 8000);
    return false;
  }
}

function setStatusBarResult(issueCount: number, model: string, latency: number): void {
  if (issueCount > 0) {
    const errors = issueCount;
    statusBarItem.text = `$(shield) SentinelAI: ${errors} issue${errors !== 1 ? "s" : ""}`;
    statusBarItem.tooltip = `SentinelAI — ${errors} issue(s) found | ${latency}ms | ${model}`;
  } else {
    statusBarItem.text = "$(shield) SentinelAI ✓";
    statusBarItem.tooltip = `SentinelAI — No issues | ${latency}ms | ${model}`;
    setTimeout(() => {
      statusBarItem.text = "$(shield) SentinelAI";
    }, 4000);
  }
}
