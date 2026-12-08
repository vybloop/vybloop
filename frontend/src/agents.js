// The coding agents a project can run, as the UI names them. The ids are the
// backend's (AGENT_CLIS in data.js).
export const AGENTS = [
  { id: 'claude', label: 'Claude Code', maker: 'Anthropic', account: 'Uses your Claude subscription or Anthropic account.' },
  { id: 'codex', label: 'Codex', maker: 'OpenAI', account: 'Uses your ChatGPT plan or OpenAI account.' },
  { id: 'copilot', label: 'GitHub Copilot', maker: '', account: 'Uses the Copilot plan on your GitHub account.' },
  { id: 'antigravity', label: 'Antigravity', maker: 'Google', account: 'Uses your Google account.' },
];

// Those this Loop offers (the config's `agents`; all until it's known).
export const offered = config => AGENTS.filter(a => config?.agents?.includes(a.id) ?? true);

export const agentId = id => (AGENTS.some(a => a.id === id) ? id : 'claude');

// "Claude Code 2.1.0, Codex 0.9.0, …" from an update's { versions }.
export const versionList = (versions, config) =>
  offered(config).map(a => `${a.label} ${versions[a.id] ?? '(not installed: the download failed)'}`).join(', ');
