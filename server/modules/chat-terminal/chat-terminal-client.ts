/**
 * LinkCli's terminal chat client: one session of the server's chat, in a
 * terminal, live alongside the web page.
 *
 * The server owns the session's agent process. This client is only another
 * window on it, exactly like a browser tab: it subscribes to the session over
 * the chat websocket (`watch: true`, so turns started from the web page stream
 * here too), prints what the run emits, and sends what is typed as `chat.send`
 * (or `chat.steer` while a turn runs). Nothing here starts a provider CLI, so
 * the terminal and the web page can never fork the conversation.
 *
 * Runs two ways: as a script (`node chat-terminal-client.js --session <id>`),
 * which the Shell tab launches in its pty with the page's token in the
 * environment; and through `linkcli attach`, which asks for the account's
 * username and password when no token is given.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

type AnyRecord = Record<string, any>;

/** Where and as whom the client connects, and which session it opens. */
export type ChatTerminalOptions = {
  serverUrl: string;
  token: string | null;
  sessionId: string | null;
  projectPath: string | null;
  provider: string;
};

type PendingQuestion = {
  requestId: string;
  toolName: string;
  input: AnyRecord;
};

const style = {
  dim: (text: string) => `\x1b[2m${text}\x1b[0m`,
  bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
  cyan: (text: string) => `\x1b[36m${text}\x1b[0m`,
  green: (text: string) => `\x1b[32m${text}\x1b[0m`,
  yellow: (text: string) => `\x1b[33m${text}\x1b[0m`,
  red: (text: string) => `\x1b[31m${text}\x1b[0m`,
};

const HISTORY_ON_ATTACH = 12;
const RECONNECT_DELAY_MS = 2000;

/** Reads `--name value` / `--name=value` style arguments. */
function readArgument(argumentsList: string[], name: string): string | null {
  for (let index = 0; index < argumentsList.length; index++) {
    const argument = argumentsList[index];
    if (argument === `--${name}`) {
      return argumentsList[index + 1] ?? null;
    }
    if (argument.startsWith(`--${name}=`)) {
      return argument.slice(name.length + 3);
    }
  }
  return null;
}

/**
 * Builds the client's options from a command line and the environment the
 * Shell tab (or the user) provides. A bare first argument is the session id.
 */
export function readChatTerminalOptions(argumentsList: string[], environment: NodeJS.ProcessEnv): ChatTerminalOptions {
  const port = environment.SERVER_PORT || environment.PORT || '3001';
  const bareSessionId = argumentsList.find((argument) => !argument.startsWith('--')
    && !['--session', '--project', '--provider', '--url'].includes(argumentsList[argumentsList.indexOf(argument) - 1] ?? ''));
  return {
    serverUrl: (readArgument(argumentsList, 'url') || environment.LINKCLI_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, ''),
    token: environment.LINKCLI_TOKEN || null,
    sessionId: readArgument(argumentsList, 'session') || bareSessionId || null,
    projectPath: readArgument(argumentsList, 'project') || null,
    provider: readArgument(argumentsList, 'provider') || 'claude',
  };
}

function oneLine(value: unknown, max = 100): string {
  const text = (typeof value === 'string' ? value : JSON.stringify(value ?? '')) || '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The one argument that says what a tool call does, the way the web page's one-line rows do. */
function describeToolInput(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') {
    return oneLine(input);
  }
  const record = input as AnyRecord;
  if (Array.isArray(record.questions) && record.questions[0]?.question) {
    return oneLine(record.questions.map((entry: AnyRecord) => entry.question).join(' / '));
  }
  const key = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']
    .find((candidate) => typeof record[candidate] === 'string' && record[candidate]);
  if (key) {
    return oneLine(record[key]);
  }
  return toolName === 'TodoWrite' ? 'update todos' : oneLine(record);
}

/** Runs the client until the user quits. Resolves with the process exit code. */
export async function runChatTerminalClient(options: ChatTerminalOptions): Promise<number> {
  const output = process.stdout;
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true, historySize: 200 });

  let token = options.token;
  let sessionId = options.sessionId;
  let provider = options.provider;
  let isRunning = false;
  let lastSeq = 0;
  let streamedText = '';
  let lineBuffer = '';
  let socket: WebSocket | null = null;
  let closing = false;
  let interruptArmedAt = 0;
  const questions: PendingQuestion[] = [];
  const shownRequestIds = new Set<string>();

  // ----- output: whole lines above the prompt, the prompt redrawn under them
  const promptText = () => {
    const question = questions[0];
    if (question) {
      return style.yellow('? ');
    }
    return isRunning ? style.dim('… ') : style.cyan('› ');
  };
  const printLines = (text: string) => {
    readline.clearLine(output, 0);
    readline.cursorTo(output, 0);
    output.write(text.endsWith('\n') ? text : `${text}\n`);
    rl.setPrompt(promptText());
    rl.prompt(true);
  };
  const flushStream = () => {
    if (lineBuffer) {
      printLines(lineBuffer);
      lineBuffer = '';
    }
  };
  const writeStream = (chunk: string) => {
    lineBuffer += chunk;
    const lastNewline = lineBuffer.lastIndexOf('\n');
    if (lastNewline >= 0) {
      printLines(lineBuffer.slice(0, lastNewline + 1));
      lineBuffer = lineBuffer.slice(lastNewline + 1);
    }
  };
  const refreshPrompt = () => {
    rl.setPrompt(promptText());
    rl.prompt(true);
  };

  // ----- REST
  const api = async (method: string, route: string, body?: unknown): Promise<AnyRecord> => {
    const response = await fetch(`${options.serverUrl}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({})) as AnyRecord;
    if (!response.ok) {
      throw new Error(payload?.error?.message || payload?.error || payload?.message || `HTTP ${response.status}`);
    }
    return payload;
  };

  const ask = (question: string, hidden = false): Promise<string> => new Promise((resolve) => {
    if (!hidden) {
      rl.question(question, resolve);
      return;
    }
    // Hide what is typed: readline writes through _writeToOutput.
    const writable = rl as unknown as { _writeToOutput: (text: string) => void };
    const original = writable._writeToOutput.bind(rl);
    writable._writeToOutput = (text: string) => {
      original(text.startsWith(question) ? question : '');
    };
    rl.question(question, (answer) => {
      writable._writeToOutput = original;
      output.write('\n');
      resolve(answer);
    });
  });

  // ----- sign in when no token was handed over (`linkcli attach` over SSH)
  if (!token) {
    const status = await api('GET', '/api/auth/status').catch(() => ({} as AnyRecord));
    if (status.needsSetup) {
      output.write(style.red('No account exists yet. Open the web page once to create it.\n'));
      rl.close();
      return 1;
    }
    output.write(style.dim(`Sign in to LinkCli at ${options.serverUrl}\n`));
    const username = (await ask('Username: ')).trim();
    const password = await ask('Password: ', true);
    try {
      const login = await api('POST', '/api/auth/login', { username, password });
      token = login.token || login.data?.token || null;
    } catch (error) {
      output.write(style.red(`Sign-in failed: ${(error as Error).message}\n`));
      rl.close();
      return 1;
    }
  }

  // ----- the session: the one named, or (on the first message) a new one in the project
  if (!sessionId && !options.projectPath) {
    output.write(style.red('Name a session (linkcli attach <session-id>) or a project (--project <path>).\n'));
    rl.close();
    return 1;
  }
  const helpLine = style.dim('Shared live with the web page. Enter sends; while a turn runs it steers it. Ctrl-C stops a turn, Ctrl-D quits.\n');
  if (!sessionId) {
    // Nothing is created until something is sent, so opening and closing
    // the Shell tab never leaves empty sessions behind.
    output.write(`${style.bold('LinkCli')} ${style.dim('·')} ${path.basename(options.projectPath ?? '')} ${style.dim(`(${provider}, new chat)`)}\n`);
    output.write(helpLine);
  } else {
    try {
      const details = (await api('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}`)).data ?? {};
      provider = details.provider || provider;
      const title = [details.project?.displayName, details.summary].filter(Boolean).join(' · ') || sessionId;
      output.write(`${style.bold('LinkCli')} ${style.dim('·')} ${title} ${style.dim(`(${provider})`)}\n`);
      output.write(helpLine);

      const history = (await api('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages?limit=${HISTORY_ON_ATTACH}`)).data ?? {};
      const messages: AnyRecord[] = Array.isArray(history.messages) ? history.messages : [];
      if (messages.length > 0) {
        output.write(style.dim('── earlier ──\n'));
        for (const message of messages) {
          if (message.kind === 'text' && message.role === 'user') {
            output.write(`${style.cyan('›')} ${oneLine(message.content, 400)}\n`);
          } else if (message.kind === 'text' && message.role === 'assistant') {
            output.write(`${message.content}\n`);
          } else if (message.kind === 'tool_use') {
            output.write(style.dim(`● ${message.toolName} ${describeToolInput(message.toolName, message.toolInput)}\n`));
          }
        }
        output.write(style.dim('── now ──\n'));
      }
    } catch (error) {
      output.write(style.red(`Could not open the session: ${(error as Error).message}\n`));
      rl.close();
      return 1;
    }
  }

  const send = (frame: AnyRecord) => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
      return true;
    }
    printLines(style.red('Not connected to the server; try again in a moment.'));
    return false;
  };

  // ----- questions the run is waiting on
  const presentQuestion = (question: PendingQuestion) => {
    if (shownRequestIds.has(question.requestId)) {
      return;
    }
    shownRequestIds.add(question.requestId);
    questions.push(question);
    if (questions.length === 1) {
      showQuestion(question);
    }
  };
  const showQuestion = (question: PendingQuestion) => {
    flushStream();
    if (question.toolName === 'AskUserQuestion' || question.toolName === 'question') {
      const list: AnyRecord[] = Array.isArray(question.input.questions) ? question.input.questions : [];
      const lines = list.map((entry, index) => {
        const options: AnyRecord[] = Array.isArray(entry.options) ? entry.options : [];
        const choices = options.map((option, optionIndex) => `   ${optionIndex + 1}) ${option.label}${option.description ? style.dim(` — ${oneLine(option.description, 80)}`) : ''}`);
        return [`${style.yellow(list.length > 1 ? `Q${index + 1}.` : 'Q.')} ${entry.question}${entry.multiSelect ? style.dim(' (several: 1,3)') : ''}`, ...choices].join('\n');
      });
      printLines(`${lines.join('\n')}\n${style.dim(list.length > 1 ? 'Answer each with numbers or your own words, separated by ";" — empty skips.' : 'Answer with a number or your own words — empty skips.')}`);
    } else if (question.toolName === 'McpElicitation') {
      printLines(style.yellow(`An MCP server needs information from you — answer it in the web page.`));
    } else {
      printLines(`${style.yellow(`Allow ${question.toolName}?`)} ${describeToolInput(question.toolName, question.input)}\n${style.dim('y = allow, n = deny (anything else is sent as the reason)')}`);
    }
    refreshPrompt();
  };
  const settleQuestion = (requestId: string) => {
    const index = questions.findIndex((question) => question.requestId === requestId);
    if (index < 0) {
      return;
    }
    questions.splice(index, 1);
    if (index === 0 && questions[0]) {
      showQuestion(questions[0]);
    } else {
      refreshPrompt();
    }
  };
  const answerQuestion = (question: PendingQuestion, line: string) => {
    const reply = line.trim();
    if (question.toolName === 'McpElicitation') {
      printLines(style.dim('Answer this one in the web page.'));
      return;
    }
    if (question.toolName === 'AskUserQuestion' || question.toolName === 'question') {
      const list: AnyRecord[] = Array.isArray(question.input.questions) ? question.input.questions : [];
      const parts = list.length > 1 ? reply.split(';') : [reply];
      const labelLists = list.map((entry, index) => {
        const part = (parts[index] ?? '').trim();
        if (!part) {
          return [];
        }
        const options: AnyRecord[] = Array.isArray(entry.options) ? entry.options : [];
        const picks = part.split(/[,\s]+/).filter(Boolean);
        const allNumbers = picks.every((pick) => /^\d+$/.test(pick) && options[Number(pick) - 1]);
        return allNumbers ? picks.map((pick) => String(options[Number(pick) - 1].label)) : [part];
      });
      // OpenCode takes label lists; Claude takes { question: "a, b" }.
      const updatedInput = provider === 'opencode'
        ? { answers: labelLists }
        : {
          ...question.input,
          answers: Object.fromEntries(list
            .map((entry, index) => [entry.question, labelLists[index].join(', ')])
            .filter(([, answer]) => answer)),
        };
      send({ type: 'chat.permission-response', requestId: question.requestId, allow: true, updatedInput });
    } else if (/^(y|yes|是|好)$/i.test(reply)) {
      send({ type: 'chat.permission-response', requestId: question.requestId, allow: true });
    } else {
      send({
        type: 'chat.permission-response',
        requestId: question.requestId,
        allow: false,
        ...(reply && !/^(n|no|否)$/i.test(reply) ? { message: reply } : {}),
      });
    }
    settleQuestion(question.requestId);
  };

  // ----- live events
  const handleEvent = (event: AnyRecord) => {
    if (event.sessionId && event.sessionId !== sessionId) {
      return;
    }
    if (typeof event.seq === 'number') {
      lastSeq = Math.max(lastSeq, event.seq);
    }
    switch (event.kind) {
      case 'chat_subscribed': {
        if (event.isProcessing && !isRunning) {
          // A turn started elsewhere: its events are numbered from 1 again.
          if (typeof event.lastSeq !== 'number') {
            lastSeq = 0;
          }
          isRunning = true;
          refreshPrompt();
        } else if (!event.isProcessing && isRunning && typeof event.lastSeq === 'number') {
          isRunning = false;
          refreshPrompt();
        }
        for (const pending of Array.isArray(event.pendingPermissions) ? event.pendingPermissions : []) {
          presentQuestion({ requestId: pending.requestId, toolName: pending.toolName, input: pending.input ?? {} });
        }
        return;
      }
      case 'stream_delta':
        if (typeof event.content === 'string') {
          streamedText += event.content;
          writeStream(event.content);
        }
        return;
      case 'stream_end':
        flushStream();
        return;
      case 'text':
        if (event.role === 'user') {
          flushStream();
          printLines(`${style.cyan('›')} ${event.content ?? ''}`);
          return;
        }
        flushStream();
        // The final text repeats what was just streamed.
        if (streamedText && oneLine(streamedText, 10_000) === oneLine(event.content, 10_000)) {
          streamedText = '';
          return;
        }
        streamedText = '';
        if (event.content) {
          printLines(String(event.content));
        }
        return;
      case 'thinking':
        flushStream();
        printLines(style.dim('✻ thinking…'));
        return;
      case 'tool_use':
        flushStream();
        printLines(`${style.green('●')} ${style.bold(event.toolName ?? 'tool')} ${style.dim(describeToolInput(event.toolName, event.toolInput))}`);
        return;
      case 'tool_result': {
        const result = event.toolResult ?? {};
        // Bash keeps its output in the structured result, not in `content`.
        const text = typeof result.content === 'string' && result.content.trim()
          ? result.content
          : String(result.toolUseResult?.stdout || result.toolUseResult?.stderr || '');
        const firstLine = oneLine(text.trim().split('\n')[0] ?? '', 100);
        printLines(result.isError ? style.red(`  ⎿ ${firstLine || 'error'}`) : style.dim(`  ⎿ ${firstLine || 'done'}`));
        return;
      }
      case 'permission_request':
        presentQuestion({ requestId: event.requestId, toolName: event.toolName, input: event.input ?? {} });
        return;
      case 'permission_resolved':
      case 'permission_cancelled':
        if (questions[0]?.requestId === event.requestId) {
          printLines(style.dim('  (answered elsewhere)'));
        }
        settleQuestion(event.requestId);
        return;
      case 'task_notification':
        printLines(style.dim(`◆ ${oneLine(event.content ?? event.text ?? event.summary ?? 'task update', 120)}`));
        return;
      case 'error':
        flushStream();
        printLines(style.red(`✗ ${event.content ?? event.error ?? 'error'}`));
        return;
      case 'protocol_error':
        if (event.code === 'STEER_UNAVAILABLE') {
          return;
        }
        printLines(style.red(`✗ ${event.message ?? event.code}`));
        return;
      case 'complete':
        flushStream();
        streamedText = '';
        isRunning = false;
        // The next run numbers its events from 1; a reconnect during it must
        // not ask for "after seq N" of this one.
        lastSeq = 0;
        questions.splice(0, questions.length);
        printLines(style.dim(event.aborted ? '── stopped ──' : '── done ──'));
        return;
      default:
    }
  };

  // ----- connection, kept open across server restarts
  let afterOpen: Array<() => void> = [];
  const connect = () => {
    const wsUrl = `${options.serverUrl.replace(/^http/, 'ws')}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    const nextSocket = new WebSocket(wsUrl);
    socket = nextSocket;
    nextSocket.on('open', () => {
      nextSocket.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq, watch: true }] }));
      const pending = afterOpen;
      afterOpen = [];
      pending.forEach((action) => action());
    });
    nextSocket.on('message', (raw) => {
      try {
        handleEvent(JSON.parse(String(raw)) as AnyRecord);
      } catch {
        // A frame this client does not understand is skipped.
      }
    });
    nextSocket.on('close', () => {
      if (closing || socket !== nextSocket) {
        return;
      }
      printLines(style.dim('(connection lost — reconnecting)'));
      setTimeout(connect, RECONNECT_DELAY_MS);
    });
    nextSocket.on('error', () => {
      // 'close' follows and schedules the retry.
    });
  };
  if (sessionId) {
    connect();
  }

  // The first message of a new chat: create the session, then connect and send.
  let creatingSession = false;
  const startNewSession = async (content: string) => {
    if (creatingSession) {
      return;
    }
    creatingSession = true;
    try {
      const created = await api('POST', '/api/providers/sessions', {
        provider,
        projectPath: options.projectPath,
        initialMessage: content,
      });
      sessionId = created.data?.sessionId ?? null;
      if (!sessionId) {
        throw new Error('the server did not return a session id');
      }
      afterOpen.push(() => {
        send({ type: 'chat.send', sessionId, content, useSessionSettings: true, options: {} });
      });
      isRunning = true;
      connect();
    } catch (error) {
      printLines(style.red(`Could not start the chat: ${(error as Error).message}`));
    } finally {
      creatingSession = false;
    }
  };

  // ----- input
  rl.setPrompt(promptText());
  rl.prompt();
  rl.on('line', (line) => {
    const question = questions[0];
    if (question) {
      answerQuestion(question, line);
      refreshPrompt();
      return;
    }
    const content = line.trim();
    if (!content) {
      refreshPrompt();
      return;
    }
    if (content === '/exit' || content === '/quit') {
      rl.close();
      return;
    }
    if (content === '/stop') {
      send({ type: 'chat.abort', sessionId });
      return;
    }
    if (!sessionId) {
      readline.moveCursor(output, 0, -1);
      readline.clearLine(output, 0);
      printLines(`${style.cyan('›')} ${content}`);
      void startNewSession(content);
      return;
    }
    if (isRunning) {
      if (send({ type: 'chat.steer', sessionId, content, messageId: randomUUID(), useSessionSettings: true })) {
        printLines(style.dim(`↳ sent into the running turn: ${oneLine(content, 80)}`));
      }
      return;
    }
    if (send({ type: 'chat.send', sessionId, content, useSessionSettings: true, options: {} })) {
      isRunning = true;
      readline.moveCursor(output, 0, -1);
      readline.clearLine(output, 0);
      printLines(`${style.cyan('›')} ${content}`);
    }
  });
  rl.on('SIGINT', () => {
    if (isRunning) {
      send({ type: 'chat.abort', sessionId });
      printLines(style.dim('stopping…'));
      return;
    }
    if (Date.now() - interruptArmedAt < 2000) {
      rl.close();
      return;
    }
    interruptArmedAt = Date.now();
    printLines(style.dim('Press Ctrl-C again (or Ctrl-D) to quit.'));
  });

  return new Promise((resolve) => {
    rl.on('close', () => {
      closing = true;
      socket?.close();
      output.write('\n');
      resolve(0);
    });
  });
}

// Run directly as a script (the Shell tab launches it this way).
const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === thisFile) {
  runChatTerminalClient(readChatTerminalOptions(process.argv.slice(2), process.env))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
