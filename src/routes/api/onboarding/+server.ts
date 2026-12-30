import type { RequestHandler } from './$types';
import { m } from '#lib/paraglide/messages.js';
import { readJsonObject } from '#lib/server/request-body.js';
import { countPersonRelations } from '#lib/server/database.js';
import { getOnboardingState, recordOnboardingEvent } from '#lib/server/onboarding.js';
import { isOnboardingEvent, needsReminder, shouldAutoOpen } from '#lib/onboarding.js';
import type { OnboardingState } from '#lib/onboarding.js';

/** The state plus the two verdicts the client draws from, so the rule is never re-derived there. */
function answer(personId: string, state: OnboardingState) {
  const hasLink = countPersonRelations(personId) > 0;
  return { ...state, autoOpen: shouldAutoOpen(state, hasLink), reminder: needsReminder(state) };
}

/** The signed-in person's wizard state (per account, so every device agrees). */
export const GET: RequestHandler = ({ locals }) => {
  const user = locals.user;
  if (!user?.id) {
    return Response.json({ error: m.api_unauthenticated() }, { status: 401 });
  }
  return Response.json(answer(user.id, getOnboardingState(user.id)));
};

/**
 * Report what happened in the wizard: `{ event }`. The client never sends a state; the server
 * applies the monotone rule of `#lib/onboarding`. A session a Canari handoff opened changes
 * nothing (the global gate refuses it before this runs).
 */
export const POST: RequestHandler = async ({ request, locals }) => {
  const user = locals.user;
  if (!user?.id) {
    return Response.json({ error: m.api_unauthenticated() }, { status: 401 });
  }
  const body = await readJsonObject(request);
  if (!body || !isOnboardingEvent(body.event)) {
    return Response.json({ error: m.api_invalid_body() }, { status: 400 });
  }
  return Response.json(answer(user.id, recordOnboardingEvent(user.id, body.event)));
};
