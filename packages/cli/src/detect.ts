import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Agent detection. Probes for the marks an installed agent leaves in a repo,
 * and names the config file avise should merge itself into.
 */

export type ConfigFormat = 'json' | 'toml';

export interface DetectedAgent {
  id: string;
  /** How it is named to the user. */
  label: string;
  /** What gave it away. */
  evidence: string[];
  /** The MCP config file to merge into, relative to the repo root. */
  configPath: string;
  configFormat: ConfigFormat;
  /** The key under which MCP servers live, for JSON configs. */
  serversKey: string;
  /** An instruction file to append the AVISE.md include to, if it exists. */
  instructionFile?: string;
}

export interface AgentProbe {
  agent: Omit<DetectedAgent, 'evidence'>;
  /** Repo-relative paths; any one of them is enough. */
  repoProbes: string[];
  /** Absolute paths under $HOME; any one of them is enough. */
  homeProbes?: string[];
}

export const AGENT_PROBES: readonly AgentProbe[] = Object.freeze([
  {
    agent: {
      id: 'claude-code',
      label: 'Claude Code',
      configPath: '.mcp.json',
      configFormat: 'json',
      serversKey: 'mcpServers',
      instructionFile: 'CLAUDE.md',
    },
    repoProbes: ['.claude', 'CLAUDE.md', '.mcp.json'],
    homeProbes: ['.claude.json', '.claude'],
  },
  {
    agent: {
      id: 'cursor',
      label: 'Cursor',
      configPath: '.cursor/mcp.json',
      configFormat: 'json',
      serversKey: 'mcpServers',
      instructionFile: 'AGENTS.md',
    },
    repoProbes: ['.cursor'],
  },
  {
    agent: {
      id: 'codex',
      label: 'Codex',
      configPath: '.codex/config.toml',
      configFormat: 'toml',
      serversKey: 'mcp_servers',
      instructionFile: 'AGENTS.md',
    },
    repoProbes: ['.codex', 'AGENTS.md'],
  },
]);

/**
 * Which agents are installed here. A home-directory hit counts, since an agent
 * configured globally still works in this repo — but it is reported as such, so
 * the user can see why avise decided to write a file.
 */
export function detectAgents(
  repoRoot: string,
  home: string = homedir(),
): DetectedAgent[] {
  const found: DetectedAgent[] = [];

  for (const probe of AGENT_PROBES) {
    const evidence: string[] = [];
    for (const rel of probe.repoProbes) {
      if (existsSync(join(repoRoot, rel))) evidence.push(rel);
    }
    for (const rel of probe.homeProbes ?? []) {
      if (existsSync(join(home, rel))) evidence.push(`~/${rel}`);
    }
    if (evidence.length > 0) found.push({ ...probe.agent, evidence });
  }

  return found;
}
