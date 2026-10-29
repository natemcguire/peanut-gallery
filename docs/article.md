# Comment on anything (draft)

Status: stub. Outline plus first-pass paragraphs. Not for publishing yet.

Working title options:
- Let the peanut gallery comment on your web page
- Comment on anything
- The invite list is the permission system
- We built Figma comments twice in one week, so we made it a library

---

## 1. The moment

In one week we shipped two decks that needed review: a sales proposal for a client and a fund deck for a
maritime accelerator. Both times the first question after "here's the link" was "how do I tell you what to
change?" Both times we built the same thing: click a slide, drop a pin, leave a note, reply, resolve.

[Draft] The second build took an afternoon. That is the interesting part. Pin comments are not hard anymore.
What was hard was everything around them: who is allowed in, how to keep the client from seeing our notes,
and how to hear about a new comment without refreshing the page.

## 2. Why feedback on the web is still bad

- Screenshots in group chat lose the context and the thread.
- PDFs freeze the page. The page kept changing.
- Figma's comments are good because they sit on the thing. They only work inside Figma.
- Tools for this exist (bug-report widgets, preview-deploy toolbars, open annotation projects). Most are tied to
  one host, one account system, or a monthly plan per seat. [Check and name 3-4 fairly before publishing.]

## 3. The permission model is the product

[Draft] Every version of this we have seen gets stuck on identity. Accounts mean signup, passwords and a
database of users you now have to protect. SSO means your reviewer needs to be in your company. A shared
password means nobody knows who wrote what.

Email plus a one-time code sits in the middle. You type the reviewer's email once. They type the code once.
The invite list is the access control list, and removing a line ends access. That is the whole model.

## 4. Local first, cloud when you have keys

[Draft] Most review happens between two or three people over a few days. That does not need infrastructure.
peanut-gallery runs on your laptop with one SQLite file, and a single command opens a tunnel when someone remote needs
in. When you want it to stay up, `peanut-gallery deploy` looks at the keys already in your environment and picks a host.
No dashboard, no signup with us.

Point: the Heroku lesson was that deploys should take one command. The lesson after that is that you should
not need to deploy at all until you do.

## 5. Comments are now input for agents

[Draft] The part we did not expect: once comments live in a small database with a clean API, a coding agent can
read them. On our decks, the review loop became "partners leave pins, the agent reads the open threads, makes
the edits, and resolves them." `peanut-gallery watch` prints one line per new comment so an agent can wait on it.

Need: a real example with before/after, and an honest note on what still needs a human.

## 6. What it is not

No real-time cursors. No rich text. No analytics. It is for review between a small, known group of people.

## 7. Try it

`npx peanut-gallery init` (once it exists). Link to repo.

---

Notes for the full draft:
- Use the two deck stories only with permission. Strip client names if needed.
- Keep it under 1,200 words. One code block at most.
- No em dashes in the published text.
