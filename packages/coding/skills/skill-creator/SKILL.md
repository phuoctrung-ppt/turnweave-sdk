---
name: skill-creator
description: Create a new skill or improve an existing one, with its references, scripts and assets. Use it when the user wants to teach the agent a workflow, a tool, an API or the conventions of a team.
license: Complete terms in LICENSE.txt
---

# Skill Creator

A skill is a directory with a `SKILL.md`: an onboarding guide that gives the agent knowledge it does not have. It holds practical instructions for a task, not documentation of what a tool does.

## Anatomy

```
skill-name/
├── SKILL.md       required: header with name and description, then instructions
├── references/    optional: documentation, loaded when needed
├── scripts/       optional: code for work that must be exact
└── assets/        optional: files for the result, such as templates and fonts
```

The agent loads a skill in three steps (**progressive disclosure**):

1. **Name and description** are in every request. They decide whether the skill is used at all.
2. **The text of SKILL.md** is loaded when a task fits.
3. **References, scripts and assets** are loaded or run only when the text says so.

So keep `SKILL.md` and each reference below 100 lines, and split what is longer. Put a fact in one place only.

## Where it goes

- **For a project:** `.agents/skills/<name>/`, shared through Git.
- **For all projects of the user:** the directory for global skills of the application. In Forge that is `~/.config/forge/skills/<name>/`. Ask the user before writing outside the project.

A name has lowercase letters, digits and hyphens, and is the same as the directory. Combine closely related topics: one `devops` instead of `docker`, `gcloud` and `cloudflare`.

## Process

Follow the steps in order. Skip one only when its result is already clear.

### 1. Understand it with examples

Collect two or three real requests that the skill should handle, from the conversation or from the user: "What would you type when you need this?" Ask the most important question first, not all at once. Stop when it is clear what the skill has to do.

### 2. Plan the contents

For each example, think through the work from scratch. What would be written or looked up again every time?

- The same code each time → a script, such as `scripts/rotate_pdf.py`
- The same facts each time → a reference, such as `references/schema.md`
- The same starting files each time → an asset, such as `assets/hello-world/`

Read [references/resources.md](references/resources.md) for what belongs where, and [references/scripts.md](references/scripts.md) before writing a script.

### 3. Create the directory

For a new skill, run the script in the directory of this skill. It writes a template with TODO marks and example files:

```bash
python3 <directory of this skill>/scripts/init_skill.py <name> --path .agents/skills
```

Without Python, create the files by hand. A single `SKILL.md` is enough for many skills.

### 4. Write it

Start with the references, scripts and assets, then write `SKILL.md`. Delete the example files that are not needed.

- **Description:** what the skill does and when to use it, in words the user would type. One or two sentences, because it is sent with every request. No angle brackets.
- **Text:** what is the purpose, and what are the steps? Use the imperative: "Read the manifest first". Give the reason where it is not obvious.
- **Contents:** only what the agent would not know or would get wrong. Name every file of the skill, and say when to read or run it.
- **Never** put keys, passwords or personal data into a skill.

`disable-model-invocation: true` in the header leaves a skill to the user, for example a deployment.

### 5. Check it

```bash
python3 <directory of this skill>/scripts/quick_validate.py <path/to/skill>
```

Then go through the examples from step 1. Would the description lead to this skill, and only for such tasks? Do the instructions lead to a good result? Test every script. To hand the skill on as a zip file, run `scripts/package_skill.py <path/to/skill> [output directory]` in the same way.

### 6. Improve it

Use the skill for real work, notice where the agent struggles, and change `SKILL.md` or its files. A changed skill counts from the next time it is loaded.
