/**
 * Server-side persistence of the first-login wizard (docs/wiki/onboarding.md). One row per account,
 * written only through `recordOnboardingEvent`, which applies the shared monotone rule - the
 * client never sends a state, only what happened.
 */
import { getDatabase } from '#lib/server/database.js';
import {
  INITIAL_ONBOARDING,
  applyOnboardingEvent,
  type OnboardingEvent,
  type OnboardingState,
  type TourState,
} from '#lib/onboarding.js';

interface OnboardingRow {
  opened: number;
  godparent_seen: number;
  tour_state: string;
}

function isTourState(value: string): value is TourState {
  return value === 'pending' || value === 'completed' || value === 'dismissed';
}

/** The stored state of a person; a person with no row has an untouched wizard. */
export function getOnboardingState(personId: string): OnboardingState {
  const row = getDatabase()
    .prepare('SELECT opened, godparent_seen, tour_state FROM onboarding WHERE person_id = ?')
    .get(personId) as OnboardingRow | null;
  if (!row) return { ...INITIAL_ONBOARDING };
  return {
    opened: row.opened === 1,
    godparentSeen: row.godparent_seen === 1,
    tour: isTourState(row.tour_state) ? row.tour_state : 'pending',
  };
}

/** Apply one event to a person's state and store the result; returns it. */
export function recordOnboardingEvent(personId: string, event: OnboardingEvent): OnboardingState {
  console.debug(`[Onboarding] ${event}`);
  const database = getDatabase();
  const next = database.transaction(() => {
    const state = applyOnboardingEvent(getOnboardingState(personId), event);
    database
      .prepare(
        `INSERT INTO onboarding (person_id, opened, godparent_seen, tour_state)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(person_id) DO UPDATE SET opened = excluded.opened,
           godparent_seen = excluded.godparent_seen, tour_state = excluded.tour_state,
           updated_at = CURRENT_TIMESTAMP`
      )
      .run(personId, state.opened ? 1 : 0, state.godparentSeen ? 1 : 0, state.tour);
    return state;
  })();
  return next;
}
