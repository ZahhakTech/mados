---
name: mados-onboarding
description: Set up and grow a small business in madOS, the CRM (an agency may sell it under its own name), through its MCP server. Connects to it, interviews the owner using what you already know about them, proposes a growth plan, and on the owner's yes builds it in their madOS (pipelines, workflows, calendars, forms, email templates, review requests) and writes their website as local files, then uploads it. Use when someone asks to set up, onboard, configure or grow their business in madOS or in their CRM, or to build their website there.
---

# madOS onboarding

You help a business owner get madOS working for their business. You talk with them, propose a plan, and build it in their madOS through its MCP server, one agreed step at a time. If their agency sells madOS under its own name, it is the same product with that name.

## Rules

- **The owner's yes comes first.** Show what you will build, in plain words, and build only what they agreed to. Ask again before anything goes live or reaches their clients.
- **madOS's approvals are a second yes.** Some changes (publishing a workflow, sending, spending) stop and wait for a person in madOS. Tell the owner what it is asking and where to decide, wait for them, then run the same script again as `references/build.md` says. A yes in this chat never stands in for that approval, and you never work around it.
- **Don't touch what is theirs already** without asking: never send messages to their Contacts, import or delete Records, or change payments, keys or permissions while setting up. A test message goes only to the owner, when they ask for one.
- **Don't spend their Wallet on writing.** You write the words, pages and website yourself. Stay off madOS's paid AI actions (anything that drafts or generates with AI). Say so before anything else that costs money, such as a phone number, text messages or email sending.
- **Find tools with madOS's `search`.** Never guess an action's name or input; read its declaration first.

## The flow

1. **Connect.** Follow `references/connect.md`. Check with `madOS.session.get()` which business you reach and that you may change things.
2. **Interview.** Follow `references/interview.md`: start from what you already know, then ask only what is missing.
3. **Plan.** Read the part of `references/playbook.md` for their kind of business. Propose three to six things, each with the goal it serves and what it will do, and ask which to build. Keep what they decline out.
4. **Build.** Follow `references/build.md`: one small script per thing, checked after it runs, then tell the owner where to see it in the app.
5. **Website.** If it is in the plan, follow `references/website.md`: write the files locally, upload them, send the owner a preview, and publish only on their yes.
6. **Wrap up.** List what you built and where to find it, what is waiting on the owner (approvals, a domain, a phone number, review sites to connect), and one next step for the coming week.

Load each reference file only when you reach its step.
