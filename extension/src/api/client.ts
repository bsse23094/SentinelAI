/** Node HTTP(S) transport; every source transfer requires a valid scoped grant. */
import * as http from "http";
import * as https from "https";
import { AnalyzeRequest, AnalyzeResponse } from "../types";
import { AnalysisGrant, assertAnalysisGrant, consumeAnalysisGrant } from "../privacy/analysisConsent";

export function analyzeCode(request: AnalyzeRequest, grant: AnalysisGrant, uri: string): Promise<AnalyzeResponse> {
  return new Promise((resolve, reject) => {
    // Recheck immediately before opening a socket; use the reviewed snapshot
    // rather than re-resolving a possibly changed endpoint after consent.
    try { assertAnalysisGrant(grant, uri); }
    catch (error) { reject(error); return; }
    if (request.analysisType.join(",") !== grant.settings.agents.join(",") ||
        (grant.mode !== "selection" && request.code.split("\n").length > grant.settings.maxLines)) {
      reject(new Error("SentinelAI: Request exceeds the approved analysis scope; no request sent."));
      return;
    }

    try { consumeAnalysisGrant(grant, uri); }
    catch (error) { reject(error); return; }
    const url = new URL(grant.settings.endpoint);
    const body = JSON.stringify(request);
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    };
    if (grant.settings.secret) headers["X-Sentinel-Secret"] = grant.settings.secret;
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request({
      hostname: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname,
      method: "POST",
      headers,
    }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => {
        // Do not follow redirects: the user approved precisely one endpoint.
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`SentinelAI API error (${res.statusCode ?? "unknown status"}) at ${url.href}`));
          return;
        }
        try {
          const parsed = JSON.parse(data) as AnalyzeResponse;
          if (!parsed || !Array.isArray(parsed.issues)) throw new Error();
          resolve(parsed);
        } catch {
          // Error bodies may echo submitted code or authentication material.
          reject(new Error(`SentinelAI: Invalid API response from ${url.href}`));
        }
      });
      res.on("error", () => reject(new Error(`SentinelAI: Response interrupted at ${url.href}`)));
    });
    req.on("error", () => reject(new Error(`SentinelAI: Network error at ${url.href}`)));
    req.end(body);
  });
}
