import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Text } from 'ink'
import { Panel } from './panels.js'
import { GIT_PANEL_MESSAGES as MSG } from '@turnweave/coding'

const exec = promisify(execFile)
export interface GitSummary { branch: string; changes: Array<{ status: string; path: string }>; diff: string; stagedDiff: string }
export async function readGitSummary(root: string): Promise<GitSummary | undefined> {
  const git = async (...args: string[]) => (await exec('git', ['--no-optional-locks', ...args], { cwd: root, timeout: 2000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' })).stdout
  try {
    const [branch, status, diff, stagedDiff] = await Promise.all([
      git('branch', '--show-current'), git('status', '--porcelain=v1', '-z'),
      git('diff', '--no-ext-diff', '--no-textconv', '--shortstat'), git('diff', '--cached', '--no-ext-diff', '--no-textconv', '--shortstat'),
    ])
    const parts = status.split('\0').filter(Boolean)
    const changes: GitSummary['changes'] = []
    for (let index = 0; index < parts.length; index++) {
      const entry = parts[index]
      changes.push({ status: entry.slice(0, 2), path: entry.slice(3) })
      if (/[RC]/.test(entry.slice(0, 2))) index++
    }
    return { branch: branch.trim() || `detached ${String(await git('rev-parse', '--short', 'HEAD')).trim()}`, changes, diff: diff.trim(), stagedDiff: stagedDiff.trim() }
  } catch { return undefined }
}

export function GitPanel({ summary }: { summary: GitSummary | undefined }) {
  return <Panel title="Git">
    {summary ? <>
      <Text wrap="truncate-end">{summary.branch}</Text>
      <Text>{MSG.changedFiles(summary.changes.length)}</Text>
      {summary.changes.slice(0, 6).map((c, index) => <Text key={index} wrap="truncate-end">{`${c.status} ${c.path}`}</Text>)}
      {summary.changes.length > 6 && <Text dimColor>{MSG.moreFiles(summary.changes.length - 6)}</Text>}
      {summary.diff && <Text wrap="truncate-end">{summary.diff}</Text>}
      {summary.stagedDiff && <Text wrap="truncate-end">{`staged: ${summary.stagedDiff}`}</Text>}
    </> : <Text>{MSG.notRepository}</Text>}
    <Text dimColor wrap="truncate-end">{MSG.footer}</Text>
  </Panel>
}
