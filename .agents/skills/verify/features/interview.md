# Take an interview

A person picks topics and settings, answers the examiner, and reads a scored review. Answers survive a dropped connection.

## Sub-features

- Topic, question count and difficulty settings
- Typed answers when there is no microphone
- Recovery after the connection drops in the middle of grading
- The review
- A narrow screen, with tabs for topics, interview and review

## How to get to it (user POV)

Sign in, choose topics on the left, and choose **Start 6-question interview**. The question and status are in the middle, the review on the right.

## Driving it with Playwright CLI

Preconditions: the [baseline](README.md#baseline-preconditions). The scripted examiner plays one interview, so each block starts a new one. It drops the connection after the answer.

```sh
fresh() { passed || return 1; stop_child "$EXAMINER_PID" || return 1; wait "$EXAMINER_PID" 2> /dev/null; start_examiner; }
# status: the label and detail the person reads
state() { page "return (await page.locator('.voice-state').innerText()).replace(/\n+/g, ' | ')"; }
begin() { tap 'Start 6-question interview'; page "await page.getByRole('heading', { name: 'How would you introduce the visit?' }).waitFor(); await page.locator('.voice-state[data-status=listening]').waitFor()"; }
answer() { page "await page.getByRole('textbox', { name: 'Type your answer' }).fill('$1'); await page.getByRole('button', { name: 'Send answer' }).click()"; }
```

Change the settings. The button must follow: `Start 3-question combo`, then back to `Start 6-question interview`:

```sh
enter alice
page "const start = page.locator('.start-interview-button'), count = page.getByRole('combobox', { name: 'Questions' }), topic = page.getByRole('button', { name: 'Prevention' }); await count.selectOption('3'); await topic.click(); const combo = await start.innerText(); await topic.click(); await count.selectOption('6'); return [combo, await start.innerText()]"
```

Answer a question and lose the connection. The console must show 0 errors. If the web server could not download the fonts, it shows exactly 2, both for a stylesheet on `fonts.googleapis.com`. The review must quote your answer, so the server kept it. The status must be `Complete | Your review is ready and published in Reports.`:

```sh
fresh; pw reload > /dev/null; begin; state
answer 'I would ask about their interests.'
page "const review = page.getByRole('complementary', { name: 'Interview review' }); await review.getByText('Reviewed answer: I would ask about their interests.').waitFor(); return 'review shown'"
state
pw screenshot --filename=review.png > /dev/null; pw console error > $EVIDENCE/console.txt; cat $EVIDENCE/console.txt
```

Two room requests prove the reconnect asked for a new ticket. Expect `2`:

```sh
page "return page.evaluate(() => performance.getEntriesByType('resource').filter(e => e.name.includes('/api/session')).length)"
```

Try answers that must not be sent. Blank text must leave **Send answer** disabled (`true`), and 5,000 typed characters must stop at `1000`:

```sh
fresh; pw reload > /dev/null; begin
page "const box = page.getByRole('textbox', { name: 'Type your answer' }); await box.fill('   '); const blank = await page.getByRole('button', { name: 'Send answer' }).isDisabled(); await box.fill(''); await box.focus(); await page.keyboard.insertText('x'.repeat(5000)); return [blank, (await box.inputValue()).length]"
```

Lose the session in the same interview, then answer. The reconnect must be refused and the page must show `Sign in with Sidequest`:

```sh
pw cookie-delete better-auth.session_data > /dev/null; answer 'Too late.'
page "await page.getByRole('button', { name: 'Sign in with Sidequest' }).waitFor(); return 'refused'"
```

Repeat on a phone-sized window. The review tab must open by itself, and nothing may be cut off in the screenshots:

```sh
fresh; pw resize 390 844 > /dev/null; enter alice; pw screenshot --filename=phone-setup.png > /dev/null
begin; pw screenshot --filename=phone-question.png > /dev/null; answer 'I would greet the child first.'
page "await page.getByText('Reviewed answer: I would greet the child first.').waitFor(); return page.getByRole('button', { name: 'Review', exact: true }).getAttribute('aria-current')"
pw screenshot --filename=phone-review.png > /dev/null; pw resize 1440 1000 > /dev/null
```

## Gotchas

- The examiner ignores **End interview**, so ending early is not covered here. `web/test/angry-cat-app.test.tsx` has the client half.
- The browser has no microphone, so the text box opens by itself. Speech, audio and captions need a person.
- Scores and the review text come from the script. They say nothing about grading.
