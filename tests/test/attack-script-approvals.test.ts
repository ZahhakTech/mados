// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("an Account script's calls through the app", () => {
  it("regression: a script's bulk delete of 21 Contacts waits for the viewing User; the script approving its own request is forbidden; once Sam approves, the same call runs once", async () => {
    await attackCheck('script-approvals.ts', "a script's sensitive call waits for the viewing User, the script cannot approve it, and the approved call runs once", { h, expect: acceptanceExpect });
  }, 300_000);

  it("regression: a script given view scopes alone is refused sites.editor.open, live-updates.token and calls.softphone-token through the app, with no token in the answer, while Sam's own calls still answer them", async () => {
    await attackCheck('script-approvals.ts', "a script given view scopes alone is refused every tool that answers a credential, and the same User's own call still answers it", { h, expect: acceptanceExpect });
  }, 300_000);

  it("regression: through the app a script gets an identity assertion for its own id to a host it lists, which carries no API rights; another script's id is forbidden and a host it does not list is invalid input, with no assertion", async () => {
    await attackCheck('script-approvals.ts', 'a script gets an identity assertion for itself alone, to a host it lists', { h, expect: acceptanceExpect });
  }, 300_000);
});
