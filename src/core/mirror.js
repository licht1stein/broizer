// The .feedback/ mirror of a project's comments, rendered as pure data:
// files(pins, at) -> [{ rel, content }]. The shell writes them atomically.
import { UNTRUSTED_NOTICE } from './policy.js';

export const FEEDBACK_README = `# .feedback (written by broizer)

A mirror of the broizer comments routed to this project, for agents without
MCP and for humans. The daemon owns the data; edits here are not read back.

- PENDING.md: open comments.
- pins/<id>.json: one comment thread each (status, claimed_by, lease_until,
  url, selector, element details, thread[]).
- events.jsonl: console, error, network and nav events from this project's pages.

${UNTRUSTED_NOTICE}

Never commit this folder.
`;

const tick = (s) => String(s || '').replace(/`/g, "'");

export function pendingMarkdown(open, at) {
  const lines = ['# broizer: open comments', '', `${open.length} open · updated ${at}`, '', '> ' + UNTRUSTED_NOTICE, ''];
  if (!open.length) lines.push('_Nothing open._');
  for (const p of open) {
    lines.push(`## #${p.number} ${p.id} (${p.status}${p.claimed_by ? ' by ' + p.claimed_by : ''})`, '');
    if (p.batch) lines.push(`- sent together: ${p.batch.index} of ${p.batch.size} (batch ${p.batch.id})`);
    lines.push(`- page: \`${tick(p.url)}\``, `- element: \`${tick(p.selector || '(page)')}\``, `- file: pins/${p.id}.json`, '');
    lines.push('```text', String(p.comment || '').replace(/```/g, "'''"), '```', '');
  }
  return lines.join('\n') + '\n';
}

// changed: pins whose files need rewriting; open: the project's open pins.
export const mirrorFiles = ({ changed = [], open = [], at, fresh = false }) => [
  ...(fresh ? [{ rel: '.gitignore', content: '# broizer mirror: never commit\n*\n' }, { rel: 'README.md', content: FEEDBACK_README }] : []),
  ...changed.map((p) => ({ rel: `pins/${p.id}.json`, content: JSON.stringify(p, null, 2) + '\n' })),
  { rel: 'PENDING.md', content: pendingMarkdown(open, at) },
];
