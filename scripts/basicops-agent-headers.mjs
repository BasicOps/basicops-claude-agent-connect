#!/usr/bin/env node
/**
 * Print the Authorization header for an agent's BasicOps MCP server.
 *
 *   node basicops-agent-headers.mjs <agent>
 *   -> {"Authorization":"Bearer ..."}
 *
 * Used as an mcpServers `headersHelper`, so the key stays in exactly one place:
 * `~/.config/basicops-agent/<agent>.env`, mode 600. The alternative is an
 * `authToken` in `<agent>.json`, which means the same secret in two files and
 * one of them eventually being the stale one.
 *
 * The BasicOps MCP endpoint identifies the agent, and the workspace, from the
 * key alone: the `?agent=` and `?workplace=` URL parameters are ignored. So
 * which workspace a server reaches is decided here, by whose key this prints.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const agent = process.argv[2];
if (!agent || !/^[a-z0-9][a-z0-9._-]*$/i.test(agent)) {
  process.stderr.write("usage: basicops-agent-headers.mjs <agent>\n");
  process.exit(2);
}

const path = join(homedir(), ".config", "basicops-agent", `${agent}.env`);
let text;
try {
  text = readFileSync(path, "utf8");
} catch (e) {
  process.stderr.write(`cannot read ${path}: ${e.message}\n`);
  process.exit(1);
}

// KEY=value, one per line, as the launchd jobs' env files are written. Quotes
// are stripped because a hand-edited file often has them and a bearer token
// with a quote in it is a 401 that looks like a revoked key.
const key = text
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l.startsWith("BASICOPS_API_KEY="))
  .map((l) => l.slice("BASICOPS_API_KEY=".length).trim().replace(/^["']|["']$/g, ""))
  .pop();

if (!key) {
  process.stderr.write(`no BASICOPS_API_KEY in ${path}\n`);
  process.exit(1);
}

process.stdout.write(JSON.stringify({ Authorization: `Bearer ${key}` }));
