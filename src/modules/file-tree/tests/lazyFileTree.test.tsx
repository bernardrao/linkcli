import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { FileTreeNode, Project } from '@/shared/types';
import { ignorePatternFor } from '@/modules/file-tree/hooks/useFileTreeIgnore';

/**
 * The tree loads one directory per request: the root with the project, every
 * other folder when it is first opened. A folder the server stopped counting
 * asks before it loads, and search reads the flat file index instead.
 */

const ROOT = '/home/user/project';

const listings: Record<string, FileTreeNode[]> = {
  [ROOT]: [
    { type: 'directory', name: 'build', path: `${ROOT}/build`, childCount: 1000, childCountIsLowerBound: true },
    { type: 'directory', name: 'src', path: `${ROOT}/src`, childCount: 1 },
    { type: 'file', name: 'README.md', path: `${ROOT}/README.md` },
  ],
  [`${ROOT}/src`]: [{ type: 'file', name: 'main.ts', path: `${ROOT}/src/main.ts` }],
  [`${ROOT}/build`]: [{ type: 'file', name: 'out.js', path: `${ROOT}/build/out.js` }],
};

const listDirectory = vi.fn(async (_projectId: string, directoryPath: string | null) => ({
  ok: true,
  json: async () => ({ path: directoryPath ?? ROOT, entries: listings[directoryPath ?? ROOT] ?? [], truncated: false }),
}));
const getFileIndex = vi.fn(async () => ({
  ok: true,
  json: async () => ({
    files: [
      { name: 'README.md', path: `${ROOT}/README.md`, relativePath: 'README.md' },
      { name: 'deep.ts', path: `${ROOT}/src/nested/deep.ts`, relativePath: 'src/nested/deep.ts' },
    ],
    truncated: false,
  }),
}));

vi.mock('@/shared/api', () => ({
  api: {
    listDirectory: (...args: [string, string | null]) => listDirectory(...args),
    getFileIndex: () => getFileIndex(),
  },
}));

const { default: FileTree } = await import('@/modules/file-tree/FileTree');

const project: Project = { projectId: 'p1', displayName: 'project', fullPath: ROOT, path: ROOT };
const requestedPaths = () => listDirectory.mock.calls.map(([, directoryPath]) => directoryPath);

beforeEach(() => {
  listDirectory.mockClear();
  getFileIndex.mockClear();
});

test('only the root loads up front; a folder loads when it is opened', async () => {
  render(<FileTree selectedProject={project} />);
  await waitFor(() => assert.ok(screen.getByText('src')));
  assert.deepEqual(requestedPaths(), [null]);

  fireEvent.click(screen.getByText('src'));
  await waitFor(() => assert.ok(screen.getByText('main.ts')));
  assert.deepEqual(requestedPaths(), [null, `${ROOT}/src`]);
});

test('a folder past the count cap asks before loading', async () => {
  render(<FileTree selectedProject={project} />);
  await waitFor(() => assert.ok(screen.getByText('build')));
  assert.ok(screen.getByText('1000+'));

  fireEvent.click(screen.getByText('build'));
  assert.ok(await screen.findByRole('dialog'));
  assert.deepEqual(requestedPaths(), [null]);

  fireEvent.click(screen.getByText(/open anyway/i));
  await waitFor(() => assert.ok(screen.getByText('out.js')));
});

test('search reads the file index and shows matches below unopened folders', async () => {
  render(<FileTree selectedProject={project} />);
  await waitFor(() => assert.ok(screen.getByText('src')));

  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'deep' } });
  await waitFor(() => assert.ok(screen.getByText('deep.ts')));
  assert.equal(getFileIndex.mock.calls.length, 1);
  assert.ok(screen.getByText('nested'));
  assert.equal(screen.queryByText('README.md'), null);
});

test('the ignore rule for an item is anchored to the project root', () => {
  assert.equal(ignorePatternFor({ type: 'directory', name: 'dist', path: `${ROOT}/web/dist` }, ROOT), '/web/dist/');
  assert.equal(ignorePatternFor({ type: 'file', name: 'a*.log', path: `${ROOT}/a*.log` }, ROOT), '/a\\*.log');
  assert.equal(
    ignorePatternFor({ type: 'directory', name: 'out', path: 'C:\\proj\\out' }, 'C:\\proj'),
    '/out/',
  );
});
