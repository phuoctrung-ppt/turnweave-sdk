# Security Policy

## Supported versions

Fixes go into the latest minor release of `@turnweave/gateway`, `@turnweave/coding`, and `@turnweave/mcp`.

| Version | Supported |
| ------- | --------- |
| 0.2.x   | Yes       |
| < 0.2   | No        |

## Reporting a vulnerability

**Do not open a public issue.** Use the [private report form](https://github.com/phuoctrung-ppt/turnweave-sdk/security/advisories/new) on GitHub instead.

Please include:

- the package and its version
- what an attacker can do, and what they need for it
- the shortest code or the steps that show the problem

Remove API keys and personal data first. We will discuss the report with you there, and publish an advisory once a fix is available.

## Scope

Examples of what counts as a vulnerability:

- a file tool of `@turnweave/coding` that leaves `workspaceRoot` or reads a file that is documented as blocked
- a tool that runs without the approval that the application asked for
- a secret that is documented as removed, but reaches the model or the output

These limits are known and documented:

- `@turnweave/coding` is not a sandbox. A program started by a command has all the permissions of the process, and the command filter does not catch commands that hide what they do. See [Running commands](packages/coding/README.md#running-commands).
- What the tools read is sent to the model provider that you configure.
- A model can follow instructions that it finds in files or tool results. Require approval for tools that change something.
