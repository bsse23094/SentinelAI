<div align="center">
  <h1>🛡️ SentinelAI</h1>
  <p><strong>AI-Powered Security, Complexity, and Code Smell Analyzer for VS Code</strong></p>
  <p>
    <img src="https://img.shields.io/badge/version-0.1.1-blue.svg" alt="Version 0.1.1">
    <img src="https://img.shields.io/badge/VS%20Code-1.85%2B-blueviolet" alt="VS Code 1.85+">
    <img src="https://img.shields.io/badge/backend-Next.js-black" alt="Next.js">
  </p>
</div>

---

**SentinelAI** is an advanced, AI-driven Visual Studio Code extension that performs comprehensive real-time code analysis. Acting as an intelligent pair programmer, it analyzes code you choose to share to detect security vulnerabilities, high cyclomatic complexity, and structural code smells.

Instead of waiting for a CI/CD pipeline, SentinelAI catches issues **inline after requesting analysis or opting into analysis on save**, directly within your editor.

## ✨ Features

- **🛡️ Security Agent**: Detects SQL injections, XSS vulnerabilities, hardcoded secrets, remote code execution (RCE) flaws, and unsafe `eval()` usage.
- **🧠 Complexity Agent**: Identifies deep nesting, god classes/functions, and overly complex logic that reduces maintainability.
- **👃 Code Smell Agent**: Highlights anti-patterns, magic numbers, duplicate code, and excessively long parameter lists.
- **🚀 Real-Time Inline Diagnostics**: Issues appear as standard VS Code squiggles directly on the problematic lines.
- **🛠️ One-Click Fixes**: Provides actionable, AI-generated "Quick Fixes" (via Code Actions) to resolve issues instantly.
- **🔍 Workspace Scanning**: Scan supported project files up to the configured cap with the `SentinelAI: Scan Workspace` command.
- **⚡ High Performance**: Implements opt-in, debounced auto-analysis on save, and SHA-256 caching on both the client and backend to avoid repeated model requests for identical analysis inputs.

## 🏗️ Architecture

SentinelAI consists of two main components:
1. **VS Code Extension (`/extension`)**: A lightweight TypeScript client that interacts with the VS Code API (Diagnostics, Hover, Code Actions, Output Channels) and orchestrates code extraction.
2. **Analysis Backend (`/api`)**: A Next.js microservice utilizing Langchain-inspired parallel execution of LLM agents (powered by Groq and OpenRouter). Features automatic model fallback: if Groq is rate-limited (429), the system transparently falls back to OpenRouter without interrupting analysis.

### Source-code privacy

**New installs do not transmit source on save.** The configured API is still
the existing hosted HTTPS backend by default. Every manual file, selection or
workspace scan asks for consent before source can be sent, showing the actual
`/api/analyze` destination, scope and payload. A refused scan sends nothing.
Both the command-palette and dashboard workspace scans honor this protection.

To use automatic analysis, explicitly set `sentinelai.triggerOnSave` to true
and approve the endpoint on the first eligible saved file. Existing explicitly
configured values are preserved, but even an existing true setting requires
session consent. Declining suppresses further automatic requests until a
relevant setting changes or the extension host restarts. Turning off save
analysis cancels queued work; changes to endpoint, authentication or analysis
settings revoke session consent. A request that was already sent cannot be
recalled. Analysis is disabled in untrusted workspaces.

Requests contain the code excerpt (up to `maxLines` for file/save/workspace
analysis, or the selected text for selection analysis), language and agent list,
and an authentication header if configured. The Output channel shows the
destination, payload size and whether an authentication header is configured,
without printing its value or the submitted source. Identical cached results
avoid a transfer. HTTPS is required for remote analysis; loopback HTTP is
allowed for local development. URLs containing embedded credentials are blocked;
HTTP redirects are not followed.

The backend uses external LLM providers (Groq and OpenRouter); even running it
on localhost does not make analysis offline. Only approve code you are permitted
to share, never approve confidential/proprietary or credential-bearing code
without appropriate authorization, and exclude sensitive directories from
workspace scans. Automatic consent covers eligible supported saved files in
the trusted window, not just the file that triggered the first prompt. Review
proposed code fixes before applying them.

### Supported Languages
JavaScript, TypeScript, Python, Java, Go, Rust, C, C++, C#, PHP, and Ruby.

## 🚀 Installation & Setup

### 1. Backend API Setup
The backend requires API keys from Groq (for the `llama-3.3-70b-versatile` model) and OpenRouter (for Claude Haiku).

```bash
# Navigate to the api directory
cd api

# Install dependencies
npm install

# Configure environment variables
# Create api/.env.local (not tracked); fill in your own API credentials.
# GROQ_API_KEY=...
# OPENROUTER_API_KEY=...
# SENTINEL_API_SECRET=... (set a strong unique value for a shared backend)

# Start the server
npm run dev
```
*The API will run on `http://localhost:3000`.* In the extension settings, set `sentinelai.apiUrl` to this address and supply `sentinelai.apiSecret` if a backend secret is configured.

### 2. Extension Installation
You can install the extension directly in VS Code by dragging and dropping the compiled `.vsix` file into the Extensions panel, or by running:

```bash
# Navigate to the extension directory
cd extension

# Install locked dependencies and package the extension
npm ci
npm run package

# Install the generated .vsix in VS Code
code --install-extension sentinelai-vscode-0.1.1.vsix
```

## ⚙️ Configuration
Access SentinelAI settings in VS Code (`File > Preferences > Settings` and search for "SentinelAI"):

| Setting | Default | Description |
|---|---|---|
| `sentinelai.apiUrl` | Hosted HTTPS backend (see package.json) | Set explicitly to `http://localhost:3000` for a local server. |
| `sentinelai.apiSecret` | Empty | Optional secret matching the backend configuration. |
| `sentinelai.triggerOnSave` | `false` | Opt in to save analysis; session approval is also required. |
| `sentinelai.debounceMs` | `2000` | Delay (in ms) before triggering analysis to prevent spam. |
| `sentinelai.maxLines` | `200` | Maximum source lines per file, saved file or workspace scan excerpt. |
| `sentinelai.maxWorkspaceFiles` | `50` | Max number of files to process when running a Workspace Scan. |
| `sentinelai.agents` | `["security", "complexity", "smell"]` | Which agents to execute during analysis. |

## 🕹️ Commands

Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`):
- **`SentinelAI: Scan Workspace`**: Requests consent for a bounded workspace scan with a progress bar.
- **`SentinelAI: Analyze File`**: Requests analysis of the current file excerpt after consent.
- **`SentinelAI: Analyze Selection`**: Requests analysis of only the highlighted text after consent.
- **`SentinelAI: Clear Diagnostics`**: Clears all current SentinelAI squiggles and cache.
- **`SentinelAI: Open Summary`**: Opens the SentinelAI sidebar dashboard.

### Regression tests

From `extension/` run `npm ci` then `npm test`. The test harness exercises the
compiled extension entry point under a mocked VS Code API and uses only a
synthetic loopback HTTP server. It blocks external sockets; no AI provider,
real workspace source, or credentials are needed.

## 📝 Ignoring Rules
To suppress a specific warning for a line of code, add a comment:
```javascript
// sentinel-disable-next-line
const token = "hardcoded_secret_token_abc123";
```

## 📜 License
This project is licensed under the MIT License.
