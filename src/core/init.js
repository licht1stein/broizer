// What `broizer init` writes, computed from what is already there. Pure:
//   planInit({ existing, cmd, hooks, origins }) -> [{ file, json? , text? }]
// existing: { mcp, settings, config, gitignore } (parsed JSON / text or null)

const isOurs = (h) => /\bhook (wake|prompt)\b/.test(String(h.command || ''));

export function planInit({ existing = {}, cmd, hooks = true, origins = [] }) {
  const out = [];
  const mcp = { ...(existing.mcp || {}) };
  mcp.mcpServers = { ...(mcp.mcpServers || {}), broizer: { command: cmd[0], args: [...cmd.slice(1), 'mcp'] } };
  out.push({ file: '.mcp.json', json: mcp });

  if (hooks) {
    const s = { ...(existing.settings || {}) };
    const all = { ...(s.hooks || {}) };
    const hookCmd = (sub) => [...cmd, 'hook', sub].map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ');
    const put = (event, entry) => { all[event] = [...(all[event] || []).filter((g) => !(g.hooks || []).some(isOurs)), entry]; };
    const wake = { hooks: [{ type: 'command', command: hookCmd('wake'), asyncRewake: true, timeout: 86400 }] };
    put('SessionStart', wake);
    put('Stop', wake);
    put('UserPromptSubmit', { hooks: [{ type: 'command', command: hookCmd('prompt'), timeout: 5 }] });
    s.hooks = all;
    out.push({ file: '.claude/settings.local.json', json: s });
  }

  if (origins.length) {
    const cfg = { ...(existing.config || {}) };
    cfg.origins = [...new Set([...(cfg.origins || []), ...origins])];
    out.push({ file: '.broizer.json', json: cfg });
  }

  const gi = existing.gitignore;
  if (typeof gi === 'string' && !/^\.feedback\/?$/m.test(gi)) out.push({ file: '.gitignore', text: gi + (gi.endsWith('\n') || !gi ? '' : '\n') + '.feedback/\n' });
  return out;
}
