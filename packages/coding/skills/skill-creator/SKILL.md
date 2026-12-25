---
name: skill-creator
description: Write a new skill or improve an existing one. Use it when the user wants to teach the agent a way of working that comes back, such as a release, a report or the conventions of a team.
---

# Write a skill

A skill is a directory with a `SKILL.md`. The agent always sees its name and description, and loads the rest only when a task fits. So the description decides whether the skill is ever used, and the body has to be worth its length.

## 1. Find out what it is for

Take what you can from the conversation and the project, then ask only for what is missing:

- What should the agent be able to do with it, and what would it do wrong without it?
- What would the user type when they need it? Collect two or three real examples.
- What does a good result look like?

Do not write a skill for something the agent does well anyway, or for facts about one project that belong into `AGENTS.md`.

## 2. Decide where it goes

For this project: `.agents/skills/<name>/SKILL.md`, which the team shares through Git. Ask the user before you write anywhere outside the project, for example for a skill in all of their projects. Use a short name in lower case with hyphens, the same for the directory. A skill of the user or the application with the same name may come first.

## 3. Write it

```markdown
---
name: release-notes
description: Write release notes from the commits since the last tag. Use it when the user prepares a release or asks what has changed.
---

# Release notes

...
```

- **Description:** say what it does and when to use it, in the words of the user. Keep it below 1024 characters, on one line.
- **Body:** give steps and rules, in the order of the work. Say why where the reason is not obvious, so that the agent decides well in cases you did not think of.
- **Examples:** one good example says more than three rules.
- **Length:** stay below 500 lines. Move long tables, templates and variants into files next to it, and say in the body when to read which one.
- **Scripts:** add one only for work that has to be exact and is the same every time. Name the command that runs it.
- **Never** put keys, passwords or personal data into a skill.

`disable-model-invocation: true` in the header keeps the agent from loading it alone. Use it for skills that only the user should start, such as a deployment.

## 4. Try it

Go through the examples from step 1. Would the description bring the agent to this skill, and only for these tasks? Would someone who knows nothing else get to a good result with the body? Change what does not hold, and show the user the result.
