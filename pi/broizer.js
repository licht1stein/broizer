// broizer for the Pi coding agent: comments the human leaves in the browser
// arrive in the session by themselves. Written by `broizer init` to
// .pi/extensions/broizer.js; safe to delete.
//
// Pi logs MCP notifications instead of showing them to the model, so this
// extension waits on the broizer daemon (`broizer hook wake`, the same command
// the Claude Code hooks use) and hands what arrives to the session as a user
// message: at once when the agent is idle, after its current work otherwise.
import { spawn } from 'node:child_process';

const BROIZER = ['broizer']; // the command, filled in by `broizer init`

export default function broizer(pi) {
  let child = null;
  let stopped = true;
  let timer = null;

  function deliver(ctx, text) {
    const message = text.trim();
    if (!message) return;
    try {
      if (ctx.isIdle()) pi.sendUserMessage(message);
      else pi.sendUserMessage(message, { deliverAs: 'followUp' });
    } catch {
      // the session went away while we were waiting
    }
  }

  function wait(ctx) {
    if (stopped) return;
    const started = Date.now();
    let err = '';
    child = spawn(BROIZER[0], [...BROIZER.slice(1), 'hook', 'wake'], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, BROIZER_WAKE: '1' } });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', () => {});
    child.on('close', (code) => {
      child = null;
      if (stopped) return;
      if (code === 2) deliver(ctx, err);
      // Back at once after a delivery or a long wait; slowly when the command fails fast.
      timer = setTimeout(() => wait(ctx), code === 2 || Date.now() - started > 5000 ? 0 : 5000);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ cwd: ctx.cwd, session_id: 'pi-' + process.pid }));
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    if (child) child.kill();
    child = null;
  }

  pi.on('session_start', async (_event, ctx) => {
    stop();
    stopped = false;
    wait(ctx);
  });
  pi.on('session_shutdown', async () => stop());
}
