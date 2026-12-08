# Connecting madOS

madOS's MCP address is the address of the app the owner signs in to, followed by `/mcp`, such as `https://app.example.com/mcp`. If their agency sells madOS under its own name, it is still that app's address.

## Add the connection

- **Claude (web, desktop and mobile):** Customize, Connectors, Add, Add custom connector. Paste the address, choose Add, then Connect.
- **Claude Code:** `claude mcp add --transport http mados https://app.example.com/mcp`, then type `/mcp`, choose `mados` and sign in.
- **ChatGPT:** add a custom MCP server with the address and OAuth (if the option is missing, turn on Developer mode in Settings, Apps, Advanced settings). ChatGPT and other apps that work better with a list of tools can use the lean address, `https://app.example.com/mcp?tools=lean`.
- **Other apps** (Cursor, VS Code, Codex, Gemini CLI): add an HTTP MCP server with the address; each signs in through the browser.

The owner signs in with their own madOS sign-in and then chooses:

- **which business** (Sub-account) you may work in;
- **what you may do:** read and draft only, or full access. Building needs full access;
- **a spending cap**, which you can suggest keeping small, since setup itself costs nothing.

## Check it

Run this with `execute` before anything else, naming the actions you expect to use:

```js
async () => {
  const s = await madOS.session.get({ tools: ["pipelines.create", "calendars.create", "workflows.create", "sites.files.write"] });
  return { me: s.user, business: s.subAccounts, access: s.grant?.access, may: s.may };
}
```

`business` lists the Sub-accounts you reach, `access` says full or read and draft, and `may` lists which of the named actions you may call. If it covers several businesses, ask which one, and pass `sub_account` (its id or exact name) on every `execute`. Keep `me.id`: it is the owner's User id, for Calendars and Tasks. If you can't change things, or a change answers `forbidden`, say so plainly and ask the owner to connect again with full access; don't try another way round.

## The two tools

- `search` runs your function over the catalogue of actions this connection may call. Each entry has its name, how a script calls it (`madOS.calendars.create`), what it does, whether it reads or writes, whether a person may have to approve it, and its TypeScript declaration (`types`).
- `execute` runs an async function against the `madOS` client and answers only what it returns.

On the lean address, the common actions are tools of their own (`contacts_create`, `sites_files_write`) and `actions_search`, `actions_run_read` and `actions_run_write` reach the rest. The flow in this skill is the same; only the calls look different.
