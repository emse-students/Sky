/**
 * The wizard's keyboard: Escape is "Plus tard", but NOT while the add-relative modal is open (that
 * modal owns the keyboard and takes the focus), and the wizard keeps Tab inside itself.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, unmount, flushSync } from 'svelte';
import OnboardingWizard from './OnboardingWizard.svelte';
import type { SessionUser } from '#lib/types/api.js';

const user: SessionUser = {
  id: 'u',
  auth_sub: 's',
  name: 'ROY Ana',
  role: 'user',
  formation: 'ICM',
  promo: 2024,
  viaHandoff: false,
};

let host: HTMLElement;
let component: Record<string, unknown>;
const onClose = vi.fn();
const report = vi.fn();

const entourage = {
  person: { id: 'u', prenom: 'Ana', nom: 'ROY', level: 2024 },
  parrains: [],
  fillots: [],
  maxParrains: { parrainage: 1, adoption: 1 },
  maxFillots: { parrainage: 3, adoption: 2 },
  canEdit: true,
};

beforeEach(() => {
  onClose.mockReset();
  report.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(entourage), { status: 200 }))
  );
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  void unmount(component);
  host.remove();
  vi.unstubAllGlobals();
});

function open(startStep: number) {
  component = mount(OnboardingWizard, {
    target: host,
    props: { user, startStep, report, onClose, onFamilyChanged: () => {} },
  });
  flushSync();
}

function press(key: string, init: KeyboardEventInit = {}) {
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  );
  flushSync();
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('OnboardingWizard keyboard', () => {
  it('takes the focus when it opens and closes on Escape ("Plus tard")', () => {
    open(0);
    expect(host.contains(document.activeElement)).toBe(true);
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps Escape for the add-relative modal while it is open', async () => {
    open(1);
    await tick();
    flushSync();
    const add = Array.from(host.querySelectorAll<HTMLButtonElement>('button.add'))[0];
    add.focus();
    add.click();
    flushSync();
    await tick();
    const search = document.querySelector<HTMLInputElement>('.search-wrapper input');
    expect(search).not.toBeNull();
    expect(document.activeElement).toBe(search);

    press('Escape');
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector('[role=dialog]')).not.toBeNull();
  });

  it('keeps Tab inside the dialog', () => {
    open(0);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('button'));
    buttons[buttons.length - 1].focus();
    press('Tab');
    expect(document.activeElement).toBe(buttons[0]);
  });
});
