# Rules for scripts

- **Language:** Node.js or Python rather than Bash, which does not work everywhere on Windows. List Python packages in `requirements.txt`.
- **Usage:** explain the arguments in `--help`, and give a clear message and an exit code other than 0 for errors. The agent sees only the output.
- **Place:** the script runs in the project, not in the directory of the skill. Find files of the skill relative to the script itself.
- **Tests:** write tests, run them, and also run the script by hand with the examples. Repeat until both work.

## Keys and other secrets

The agent may not open `.env` files, and commands that name one are blocked. It also runs commands without environment variables whose names look like keys. So:

1. The script itself reads its values: first from the environment, then from `.env` in the directory of the skill.
2. Provide `.env.example` with the names and harmless values.
3. The user creates `.env` and fills it in. Do not ask for the values in the conversation, and do not work around the block.
4. `.gitignore` must cover `.env` before the user creates it.
5. The script never prints a secret, not even in an error, because its output goes to the model.
6. Tests use mocks and need no real values.
