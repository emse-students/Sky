/**
 * The first-login wizard's state and the ONE rule that decides what it shows. Pure, shared by the
 * server (which stores the events) and the client (which draws from the verdict), so the rule
 * exists once. The wiki states it in prose: docs/wiki/onboarding.md.
 */

/** How the guided tour ended: not yet, taken to its last screen, or left with "Plus tard". */
export type TourState = 'pending' | 'completed' | 'dismissed';

/** Everything Sky remembers of a person's wizard, per account, across devices. */
export interface OnboardingState {
  /** The wizard was shown at least once (it opens by itself only the first time). */
  opened: boolean;
  /** The godparent / godchildren step was displayed (done or skipped, it was seen). */
  godparentSeen: boolean;
  tour: TourState;
}

/** What a client reports; each one only ever moves the state forward. */
export const ONBOARDING_EVENTS = [
  'opened',
  'godparent_seen',
  'tour_completed',
  'tour_dismissed',
] as const;
export type OnboardingEvent = (typeof ONBOARDING_EVENTS)[number];

export const INITIAL_ONBOARDING: OnboardingState = {
  opened: false,
  godparentSeen: false,
  tour: 'pending',
};

export function isOnboardingEvent(value: unknown): value is OnboardingEvent {
  return typeof value === 'string' && (ONBOARDING_EVENTS as readonly string[]).includes(value);
}

/** The state after an event. Monotone: nothing un-opens, un-sees, or turns a completed tour back. */
export function applyOnboardingEvent(
  state: OnboardingState,
  event: OnboardingEvent
): OnboardingState {
  switch (event) {
    case 'opened':
      return { ...state, opened: true };
    case 'godparent_seen':
      return { ...state, opened: true, godparentSeen: true };
    case 'tour_completed':
      return { ...state, opened: true, tour: 'completed' };
    case 'tour_dismissed':
      return {
        ...state,
        opened: true,
        tour: state.tour === 'completed' ? 'completed' : 'dismissed',
      };
  }
}

/**
 * The wizard opens by itself exactly once per account: when it was never shown AND the person has
 * no godparent or godchild link yet (owner, 2026-12-30). An account that already has a link never
 * sees it automatically (it can still be reached from nothing else: there is no reminder either,
 * as the reminder needs `opened`); a new account has no link, so it always does.
 */
export function shouldAutoOpen(state: OnboardingState, hasLink: boolean): boolean {
  return !state.opened && !hasLink;
}

/**
 * The discreet banner: shown once the wizard was opened and until BOTH halves are behind the
 * person - the godparent step displayed at least once, and the tour finished or dismissed.
 */
export function needsReminder(state: OnboardingState): boolean {
  return state.opened && !(state.godparentSeen && state.tour !== 'pending');
}
