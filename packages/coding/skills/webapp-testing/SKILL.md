---
name: webapp-testing
description: Check a local web application in a real browser with Playwright. Use it to verify a change in the UI, find out why a page misbehaves, take screenshots, or read the console and the network.
---

# Test a web application in the browser

## Before you start

- Look for what the project already has: a Playwright config, end-to-end tests, a script that starts the application. Use that, and write new tests in the same style.
- Without Playwright, ask before you install it. Prefer `npx playwright` in a JavaScript project and `pip install playwright` in a Python project. The browser is a separate download: `npx playwright install chromium`.
- Never test against a real database, real accounts or a production address. Use the test data of the project, or mock the requests with `page.route`.

## Start the server

A command that never ends blocks you. Let Playwright start and stop the server:

- In a test suite: `webServer: { command, url, reuseExistingServer: true }` in the config.
- In a single script: start the server as a child process, wait until its address answers, and stop it in `finally`.

First check whether the server already runs, and never stop one that you did not start.

## Look first, then act

1. Open the page and wait for something that shows it is ready: `await page.getByRole('heading', { name: 'Orders' }).waitFor()`. Do not wait for a fixed time.
2. See what is really there: a screenshot, `await page.locator('body').ariaSnapshot()`, or the HTML of the part in question.
3. Choose locators from what you saw, in this order: role and name, label, visible text, test id. CSS classes and positions break with the next change of the design.
4. Act, then check the result that a user would notice, not the internals.

Collect problems from the start, before the first `goto`:

```js
page.on('console', message => { if (message.type() === 'error') console.log('console:', message.text()) })
page.on('pageerror', error => console.log('page:', error.message))
page.on('requestfailed', request => console.log('failed:', request.url(), request.failure()?.errorText))
```

## What to check

- The path the user asked about, from the first to the last step.
- Empty, loading and error states. Produce an error with `page.route(url, route => route.fulfill({ status: 500 }))`.
- A narrow window (375 pixels) as well as a wide one, and use with the keyboard only.

## When a test fails

Find out whether the application or the test is wrong before you change either. Run it alone with `--trace on` and look at the state at the moment of the failure. Do not add a longer timeout or a retry to hide it.

## At the end

Remove scripts and screenshots that were only for looking. Report what you checked, what you saw, and what you did not check.
