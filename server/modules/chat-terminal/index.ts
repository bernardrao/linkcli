import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// runChatTerminalClient / readChatTerminalOptions: used by the cli module for
// `linkcli attach`, the same client the Shell tab runs, reached over SSH.
export { readChatTerminalOptions, runChatTerminalClient } from './chat-terminal-client.js';

/**
 * The program and arguments that start the terminal chat client for one
 * session (or a new one in `projectPath`). Used by the websocket module's
 * Shell tab, which runs it in a pty in place of the provider's own CLI so the
 * terminal shares the server's session with the web page instead of forking it.
 *
 * Built output runs the compiled script with the current executable (node, or
 * the single-file `linkcli`, which runs a `.js` first argument as a script);
 * a source checkout under tsx runs the TypeScript through tsx's loader.
 */
export function buildChatTerminalArgv(target: { sessionId: string | null; projectPath: string; provider: string }): string[] {
  const compiled = fileURLToPath(new URL('./chat-terminal-client.js', import.meta.url));
  const source = fileURLToPath(new URL('./chat-terminal-client.ts', import.meta.url));
  const program = fs.existsSync(compiled)
    ? [process.execPath, compiled]
    : [process.execPath, '--import', 'tsx', source];
  const targetArguments = target.sessionId
    ? ['--session', target.sessionId]
    : ['--project', target.projectPath, '--provider', target.provider];
  return [...program, ...targetArguments];
}
