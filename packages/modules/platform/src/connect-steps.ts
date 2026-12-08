// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface ConnectApp {
  id: 'claude' | 'claude-code' | 'chatgpt' | 'cursor' | 'vscode' | 'codex' | 'gemini-cli';
  name: string;
  steps: string[];
  command?: string;
  config?: { file: string; text: string };
}

export function serverKey(brandName: string, host: string): string {
  const key = brandName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return key === '' ? (host.split('.')[0] ?? 'crm').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'crm' : key.slice(0, 40);
}

export function connectSteps(brandName: string, host: string): { address: string; leanAddress: string; key: string; signIn: string; apps: ConnectApp[] } {
  const address = `https://${host}/mcp`;
  const leanAddress = `${address}?tools=lean`;
  const key = serverKey(brandName, host);
  const name = brandName === '' ? host : brandName;
  const signIn = `Sign in to ${name} when asked, then choose which Sub-accounts the app may work in and whether it may change things or only read and draft. You can end the connection at any time.`;
  return {
    address,
    leanAddress,
    key,
    signIn,
    apps: [
      {
        id: 'claude',
        name: 'Claude (web, desktop and mobile)',
        steps: [
          'In Claude, open Customize, then Connectors.',
          'Choose Add, then Add custom connector.',
          `Name it ${name}, paste ${address} as the URL, and choose Add.`,
          `Choose Connect. ${signIn}`,
          'On a Team or Enterprise plan, an Owner adds it once in Organization settings, Connectors, and each person connects it.',
        ],
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        command: `claude mcp add --transport http ${key} ${address}`,
        steps: ['Run the command below in a terminal.', `In Claude Code, type /mcp, choose ${key} and sign in. ${signIn}`],
      },
      {
        id: 'chatgpt',
        name: 'ChatGPT',
        steps: [
          'On chatgpt.com, open Plugins and choose +, then Add custom MCP server. If it is not there, turn on Developer mode in Settings, Apps, Advanced settings.',
          `Name it ${name}, paste ${address} as the Server URL and choose OAuth for Authentication.`,
          'Confirm, choose Create as a plugin, then install it.',
          signIn,
          `In a chat, type @${name} to use it.`,
        ],
      },
      {
        id: 'cursor',
        name: 'Cursor',
        config: { file: '~/.cursor/mcp.json', text: JSON.stringify({ mcpServers: { [key]: { url: address } } }, null, 2) },
        steps: [
          'Add the text below to ~/.cursor/mcp.json (for every project) or .cursor/mcp.json (for one).',
          `When Cursor connects, it opens the sign-in in your browser. ${signIn}`,
          "If it does not connect, the Output panel's MCP Logs say why.",
        ],
      },
      {
        id: 'vscode',
        name: 'VS Code (GitHub Copilot)',
        steps: [
          `Open the Command Palette and run MCP: Add Server. Choose HTTP (HTTP or Server-Sent Events), paste ${address}, and give it the ID ${key}.`,
          `Accept the sign-in request VS Code shows. ${signIn}`,
        ],
      },
      {
        id: 'codex',
        name: 'Codex (CLI and IDE extension)',
        command: `codex mcp add ${key} --url ${address}`,
        config: { file: '~/.codex/config.toml', text: `[mcp_servers.${key}]\nurl = "${address}"` },
        steps: ['Run the command below, or add the text below to ~/.codex/config.toml.', `Run codex mcp login ${key}. ${signIn}`],
      },
      {
        id: 'gemini-cli',
        name: 'Gemini CLI',
        command: `gemini mcp add --transport http ${key} ${address}`,
        steps: ['Run the command below in a terminal.', `In Gemini CLI, type /mcp auth ${key}. ${signIn}`],
      },
    ],
  };
}
