import { describe, it, expect } from 'vitest';
import {
  INITIAL_ONBOARDING,
  applyOnboardingEvent,
  isOnboardingEvent,
  needsReminder,
  shouldAutoOpen,
  type OnboardingEvent,
  type OnboardingState,
} from './onboarding';

const play = (...events: OnboardingEvent[]): OnboardingState =>
  events.reduce(applyOnboardingEvent, INITIAL_ONBOARDING);

describe('the wizard rule', () => {
  it('opens by itself only while it was never shown', () => {
    expect(shouldAutoOpen(INITIAL_ONBOARDING, false)).toBe(true);
    expect(shouldAutoOpen(play('opened'), false)).toBe(false);
  });

  it('never opens by itself for an account that already has a link', () => {
    expect(shouldAutoOpen(INITIAL_ONBOARDING, true)).toBe(false);
    expect(needsReminder(INITIAL_ONBOARDING)).toBe(false);
  });

  it('shows no reminder to someone who never opened the wizard', () => {
    expect(needsReminder(INITIAL_ONBOARDING)).toBe(false);
  });

  it('keeps the reminder when the wizard was closed on its first screen', () => {
    expect(needsReminder(play('opened'))).toBe(true);
  });

  it('keeps the reminder until BOTH the godparent step was seen and the tour is over', () => {
    expect(needsReminder(play('godparent_seen'))).toBe(true);
    expect(needsReminder(play('tour_completed'))).toBe(true);
    expect(needsReminder(play('tour_dismissed'))).toBe(true);
    expect(needsReminder(play('godparent_seen', 'tour_completed'))).toBe(false);
    expect(needsReminder(play('godparent_seen', 'tour_dismissed'))).toBe(false);
  });

  it('is monotone: a late event never undoes an earlier one', () => {
    expect(play('tour_completed', 'tour_dismissed').tour).toBe('completed');
    expect(play('tour_dismissed', 'tour_completed').tour).toBe('completed');
    const done = play('godparent_seen', 'tour_completed');
    expect(applyOnboardingEvent(done, 'opened')).toEqual(done);
  });

  it('recognises exactly the events a client may send', () => {
    expect(isOnboardingEvent('godparent_seen')).toBe(true);
    expect(isOnboardingEvent('reset')).toBe(false);
    expect(isOnboardingEvent(undefined)).toBe(false);
  });
});
