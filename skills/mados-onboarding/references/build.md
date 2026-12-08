# Building through Code Mode

## Find the action

Use `search` before every new kind of thing. Return little: names and titles first, then the declaration (`types`) of the one or two you will call. A long answer is cut.

```js
async (catalogue) => catalogue
  .filter((t) => /calendar/i.test(t.name + " " + t.title))
  .map((t) => ({ call: t.call, kind: t.kind, needsApproval: t.needsApproval, title: t.title }))
```

```js
async (catalogue) => catalogue.find((t) => t.name === "calendars.create").types
```

A few things worth knowing:

- Workflows come with ready-made recipes (a missed call texted back, a review asked for after a visit and others). Start from one when it fits, change its words, and create it as a draft.
- Many kinds of thing are drafts until published (workflows, forms, sites). Publishing is what goes live, so it gets its own yes from the owner.
- Look at what exists before you make something (`list` actions), so you don't build a second one.
- Don't use actions that draft or generate with AI: they charge the owner's Wallet, and you can write the words yourself.
- Emails and texts that workflows send are paid from the Wallet, and an empty Wallet blocks them. `wallet.get` says where the balance is; tell the owner before the plan relies on sending.
- A Calendar offers times when it has someone to book and hours: give it the owner's User id and their opening hours, then check `calendars.slots.list`. Its booking page is the app's address followed by the Calendar's `link`.
- A workflow Task "for the owner" goes to the Record's owner, and a Contact made by a form has none: name the User instead.

## One script per thing

```js
async () => {
  const day = (d) => ({ day: d, windows: [{ opens: "07:00", closes: "18:00" }] });
  const calendar = await madOS.calendars.create({
    name: "Free quote visit",
    timeZone: "America/Denver",
    durationMinutes: 45,
    bufferAfterMinutes: 30,
    assignment: { mode: "one", userIds: ["<the owner's User id>"] },
    hours: { timeZone: "America/Denver", weekly: ["mon", "tue", "wed", "thu", "fri"].map(day) },
  });
  return { id: calendar.id, name: calendar.name, link: calendar.link };
}
```

- Send a new `operation_id` (a UUID) with each script and keep it. If you run that script again, after an error or a timeout, send the same `operation_id`: changes that went through are not made twice.
- Return only ids, names and links: what you need for the next step and to tell the owner.
- If a script throws, the answer says which changes went through and which calls did not run. Fix the code and run it again with the same `operation_id`.
- If a call is refused as invalid input and the answer doesn't say which field, compare your input with the declaration for a field you left out (a Calendar's `form` needs `consent`, `null` for none).
- Up to 100 calls and 30 seconds a script. Keep each script to one thing so its answer is easy to read and report.

## When madOS asks a person

A change that needs a person (publishing a workflow is one) stops the script there; the code cannot catch it. The answer says which call stopped and that nothing after it ran, and gives an `approval` (its id and a link where a person decides) and a `resume` object.

1. Tell the owner what it asks, in plain words, and give them the link. They approve or reject it there, signed in to madOS.
2. Wait until they say they decided. You may read the request with `madOS.approvals.get({ id })`.
3. Run the same code again with the `resume` fields exactly as given (`operation_id` and `approvals`), within 24 hours. What ran before is not made again; the approved change goes through and the script goes on. A script with several such changes stops at each in turn.
4. If they rejected it, leave it out and say so.

## After each thing

Read it back (a `get` or `list`), then tell the owner what was made, where it is in the app, and anything it still needs from them.

Once a workflow is live, offer to try it (the owner fills in their own form, say) and read its step log (`workflows.logs.list`): each step it skipped says why, such as a message the Wallet could not pay for.
