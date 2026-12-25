import { describe, it, expect } from 'vitest'
import { anySegmentMatches, hasShellControl, isReadOnlyCommand, matchesCommandPattern, splitSegments, tokenize } from './command-rules.js'

describe('command rules', () => {
  it('detects shell control outside single quotes', () => {
    expect(hasShellControl('ls -la')).toBe(false)
    expect(hasShellControl("rg 'a|b' src")).toBe(false)
    expect(hasShellControl('rg "a|b" src')).toBe(true)
    for (const command of ['a; b', 'a && b', 'a | b', 'a > f', 'echo $HOME', 'echo `id`', 'a\nb', 'echo \\x']) {
      expect(hasShellControl(command)).toBe(true)
    }
  })

  it('tokenizes quoted words and rejects unbalanced quotes', () => {
    expect(tokenize(`rg "foo bar" 'x y' src`)).toEqual(['rg', 'foo bar', 'x y', 'src'])
    expect(tokenize('rg "foo')).toBeUndefined()
    expect(tokenize('ls *.ts', { allowGlobs: false })).toBeUndefined()
    expect(tokenize('rg "*.ts"', { allowGlobs: false })).toEqual(['rg', '*.ts'])
  })

  it('splits compound commands into segments', () => {
    expect(splitSegments('a && b || c; d | e & f')).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(splitSegments("echo 'a;b' && c")).toEqual(["echo 'a;b'", 'c'])
  })

  it('matches command patterns', () => {
    expect(matchesCommandPattern('npm test', 'npm test')).toBe(true)
    expect(matchesCommandPattern('npm test', 'npm test x')).toBe(false)
    expect(matchesCommandPattern('npm run *', 'npm run build')).toBe(true)
    expect(matchesCommandPattern('npm run *', 'npm run build && x')).toBe(false)
    expect(anySegmentMatches('git push *', 'ls && git push -f')).toBe(true)
  })

  it('recognizes read-only commands conservatively', () => {
    for (const command of ['ls', 'ls -la src', 'pwd', 'cat README.md', 'head -n 20 src/a.ts', 'wc -l src/a.ts', 'rg TODO src', 'grep -rn foo src', 'git status', 'git diff --stat', 'git log --oneline -5', 'git show HEAD']) {
      expect(isReadOnlyCommand(command), command).toBe(true)
    }
    for (const command of ['rm a', 'npm test', 'cat /etc/passwd', 'cat ~/.ssh/id_rsa', 'cat ../x', 'ls *', 'tail -f log', 'rg --pre ./x foo', 'rg --pre=./x foo', 'git push', 'git -c core.pager=x log', 'git diff --output=x', 'git diff --ext-diff', 'FOO=1 ls', 'cat a > b', 'grep --file=/etc/x a', 'find . -delete', '']) {
      expect(isReadOnlyCommand(command), command).toBe(false)
    }
  })
})
