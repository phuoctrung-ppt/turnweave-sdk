export const LOOP = {
  implementation: 'writing or changing code, tests, configuration or documentation in the workspace, also fixing a bug.',
  executing:
    '- Run checks as plain commands, such as `npm test` or `npm run typecheck && npm test`. With a pipe, `;` or a redirection they do not count, ' +
    'because these can hide a failure. Long output is shortened for you.\n' +
    '- After your last change run the checks that cover it. Do not run a check again when nothing has changed.\n' +
    '- The reported input of a bug is one example. Before you answer, try others of the same kind once, such as another field, spelling or caller, ' +
    'and fix those with the same cause along with it.\n' +
    '- A failed check may run again by itself after a change. Go on from that result instead of asking for it.',
  verifying:
    '- That tests or a build pass is proven by a check in the evidence with "passed": true, or by a command of this turn with exit code 0 whose output in the ' +
    'conversation shows that very result. Of an "outdated" one, or one that hides the exit code, it is not.\n' +
    '- An answer that says plainly that a check fails or cannot run, for a reason the task did not cause, counts as blocked.',
} as const
