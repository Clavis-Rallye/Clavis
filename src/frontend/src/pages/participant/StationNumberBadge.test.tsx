import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import '../../i18n';
import { StationMarkerBadge, StationNumberBadge } from './StationNumberBadge';
import { numberedStationIcon } from './stationMarker';
import type { StationState } from '../../utils/answerState';

const STATES: StationState[] = ['open', 'waiting', 'done'];

describe('StationMarkerBadge', () => {
  // The list below the map and the map itself must not drift apart.
  it.each(STATES)('%s: draws the same circle and sign as the marker on the map', (state) => {
    const host = document.createElement('div');
    host.innerHTML = numberedStationIcon(7, state, '').options.html as string;
    const marker = host.firstElementChild as HTMLElement;

    const { container } = render(<StationMarkerBadge number={7} state={state} />);
    const badge = container.firstElementChild as HTMLElement;

    for (const property of ['width', 'height', 'background', 'color', 'border', 'border-radius', 'box-shadow', 'font']) {
      expect(badge.style.getPropertyValue(property)).toBe(marker.style.getPropertyValue(property));
    }
    expect(badge.textContent).toBe('7');
    const sign = badge.querySelector('svg');
    const onMap = marker.querySelector('svg');
    if (state === 'open') {
      expect(sign).toBeNull();
      expect(onMap).toBeNull();
      return;
    }
    for (const property of ['top', 'right', 'padding', 'border', 'background', 'fill']) {
      expect(sign?.style.getPropertyValue(property)).toBe(onMap?.style.getPropertyValue(property));
    }
    expect(sign?.querySelector('path')?.getAttribute('d')).toBe(onMap?.querySelector('path')?.getAttribute('d'));
    expect(sign?.getAttribute('data-testid')).toBe(onMap?.getAttribute('data-testid'));
  });
});

describe('StationNumberBadge', () => {
  it('open: the number without a sign', () => {
    const { container } = render(<StationNumberBadge number={3} state="open" />);

    expect(container).toHaveTextContent('3');
    expect(container.querySelector('svg')).toBeNull();
  });

  it('waiting: the number with a small hourglass at its corner', () => {
    render(<StationNumberBadge number={3} state="waiting" />);

    const corner = screen.getByTestId('station-waiting-avatar-badge');
    expect(corner.querySelector('[data-testid="HourglassEmptyIcon"]')).not.toBeNull();
    expect(screen.queryByTestId('station-done-avatar-badge')).not.toBeInTheDocument();
  });

  it('done: the number with the double tick at its corner', () => {
    render(<StationNumberBadge number={3} state="done" />);

    const corner = screen.getByTestId('station-done-avatar-badge');
    expect(corner.querySelector('[data-testid="DoneAllIcon"]')).not.toBeNull();
    expect(screen.queryByTestId('station-waiting-avatar-badge')).not.toBeInTheDocument();
  });
});
