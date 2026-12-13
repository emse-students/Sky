/**
 * The step-up notice appears for a session a Canari handoff opened - and only for it - with a
 * button that starts the MiConnect sign-in coming back to the current page.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, unmount, flushSync } from 'svelte';

const state = vi.hoisted(() => ({
  page: {
    data: { user: null as { viaHandoff?: boolean } | null },
    url: new URL('https://sky.example/tree?id=p42'),
  },
}));
vi.mock('$app/state', () => state);

import StepUpNotice from './StepUpNotice.svelte';

let host: HTMLElement;
let component: Record<string, unknown>;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  void unmount(component);
  host.remove();
});

function render(user: { viaHandoff?: boolean } | null) {
  state.page.data.user = user;
  component = mount(StepUpNotice, { target: host });
  flushSync();
}

describe('StepUpNotice', () => {
  it('shows the notice and a sign-in button returning to this page for a handoff session', () => {
    render({ viaHandoff: true });
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    const link = host.querySelector<HTMLAnchorElement>('a.step-up-button')!;
    expect(link.getAttribute('href')).toBe('/auth/login?returnTo=%2Ftree%3Fid%3Dp42');
  });

  it('renders nothing for an ordinary session', () => {
    render({ viaHandoff: false });
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector('a')).toBeNull();
  });

  it('renders nothing when signed out', () => {
    render(null);
    expect(host.querySelector('a')).toBeNull();
  });
});
