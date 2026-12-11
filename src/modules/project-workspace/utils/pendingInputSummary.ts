import type { TFunction } from 'i18next';

import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import type { PendingInputItem, Question } from '@/shared/types';

/** What the pop-up says about a request: a plain-language line, and the exact thing (command, path, URL) under it. */
export type PendingInputSummary = {
  action: string;
  detail: string | null;
};

/** How the pop-up can answer a request in place. */
export type PendingInputKind = 'permission' | 'question' | 'elicitation' | 'plan';

const PLAN_TOOL_NAMES = new Set(['ExitPlanMode', 'exit_plan_mode']);

const asRecord = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

const readString = (record: Record<string, unknown>, ...keys: string[]): string => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
};

/** The first short string field of an input, as a last-resort detail line. */
const firstShortString = (record: Record<string, unknown>): string => {
  for (const value of Object.values(record)) {
    if (typeof value === 'string' && value.trim() && value.length <= 300) {
      return value.trim();
    }
    if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string')) {
      return value.join(', ');
    }
  }
  return '';
};

export function getPendingInputKind(item: PendingInputItem): PendingInputKind {
  if (item.toolName === 'AskUserQuestion') return 'question';
  if (item.toolName === MCP_ELICITATION_TOOL_NAME) return 'elicitation';
  if (PLAN_TOOL_NAMES.has(item.toolName)) return 'plan';
  return 'permission';
}

/** The questions of an AskUserQuestion request, or [] when it carries none. */
export function readQuestions(item: PendingInputItem): Question[] {
  const questions = asRecord(item.input).questions;
  return Array.isArray(questions)
    ? questions.filter((entry): entry is Question => Boolean(entry && typeof entry === 'object'
      && typeof (entry as Question).question === 'string' && Array.isArray((entry as Question).options)))
    : [];
}

/**
 * Says roughly what the agent wants to do, from the request's tool and input:
 * Bash says its own description and shows the command, file tools show the
 * path, web tools the URL or query. Unknown tools fall back to their name and
 * the first short string of their input.
 */
export function summarizePendingInput(item: PendingInputItem, t: TFunction): PendingInputSummary {
  const input = asRecord(item.input);
  const tool = item.toolName || t('inputAlert.aTool', { defaultValue: 'a tool' });

  switch (getPendingInputKind(item)) {
    case 'question': {
      const [first, ...rest] = readQuestions(item);
      return {
        action: t('inputAlert.question', { defaultValue: 'has a question for you' }),
        detail: first
          ? (rest.length > 0
            ? `${first.question} ${t('inputAlert.moreQuestions', { defaultValue: '(+{{count}} more)', count: rest.length })}`
            : first.question)
          : null,
      };
    }
    case 'elicitation':
      return {
        action: t('inputAlert.elicitation', { defaultValue: 'needs information from you' }),
        detail: readString(input, 'message') || null,
      };
    case 'plan':
      return {
        action: t('inputAlert.plan', { defaultValue: 'has a plan for you to approve' }),
        detail: readString(input, 'plan') || null,
      };
    default:
      break;
  }

  switch (item.toolName) {
    case 'Bash': {
      const command = readString(input, 'command');
      const description = readString(input, 'description');
      return {
        action: description || t('inputAlert.runCommand', { defaultValue: 'Run a command' }),
        detail: command || null,
      };
    }
    case 'Edit':
    case 'MultiEdit':
      return { action: t('inputAlert.editFile', { defaultValue: 'Edit a file' }), detail: readString(input, 'file_path') || null };
    case 'Write':
      return { action: t('inputAlert.writeFile', { defaultValue: 'Write a file' }), detail: readString(input, 'file_path') || null };
    case 'NotebookEdit':
      return { action: t('inputAlert.editFile', { defaultValue: 'Edit a file' }), detail: readString(input, 'notebook_path') || null };
    case 'Read':
      return { action: t('inputAlert.readFile', { defaultValue: 'Read a file' }), detail: readString(input, 'file_path') || null };
    case 'Glob':
    case 'Grep': {
      const pattern = readString(input, 'pattern');
      const path = readString(input, 'path');
      return {
        action: t('inputAlert.search', { defaultValue: 'Search files' }),
        detail: [pattern, path].filter(Boolean).join('  ·  ') || null,
      };
    }
    case 'WebFetch':
      return { action: t('inputAlert.fetchUrl', { defaultValue: 'Open a web page' }), detail: readString(input, 'url') || null };
    case 'WebSearch':
      return { action: t('inputAlert.webSearch', { defaultValue: 'Search the web' }), detail: readString(input, 'query') || null };
    case 'Task':
    case 'Agent':
      return {
        action: t('inputAlert.startAgent', { defaultValue: 'Start a sub-agent' }),
        detail: readString(input, 'description', 'prompt') || null,
      };
    default:
      break;
  }

  // OpenCode names its permissions (bash, edit, webfetch, …) and lists what they touch as patterns.
  const patterns = asRecord(item.context).patterns;
  const patternText = Array.isArray(patterns) ? patterns.filter((entry) => typeof entry === 'string').join(', ') : '';
  return {
    action: t('inputAlert.useTool', { defaultValue: 'Use {{tool}}', tool }),
    detail: readString(input, 'description', 'command', 'filePath', 'file_path', 'url') || patternText || firstShortString(input) || null,
  };
}
