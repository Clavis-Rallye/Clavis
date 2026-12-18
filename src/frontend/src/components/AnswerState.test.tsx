import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { axe } from 'vitest-axe';
import theme from '../theme';
import '../i18n';
import { AnswerStateChip, AnswerStateIcon } from './AnswerState';
import {
  ANSWER_STATE_SIGNS,
  STATION_MARKER_COLOR,
  WAITING_TONAL_BG,
  ZERO_SCORED_TONAL_BG,
  deriveAnswerState,
  deriveStationState,
} from '../utils/answerState';
import type { AnswerStateSign } from '../utils/answerState';

const withTheme = (ui: React.ReactElement) => render(<ThemeProvider theme={theme}>{ui}</ThemeProvider>);

/** WCAG relative luminance of an sRGB hex colour. */
const luminance = (hex: string): number => {
  const channels = [1, 3, 5]
    .map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};

/** WCAG contrast ratio of two sRGB hex colours. */
const contrast = (a: string, b: string): number => {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
};

// Icon, colour and name per sign.
const MODEL: Record<AnswerStateSign, { testId: string; color: string; name: string }> = {
  open: { testId: 'RadioButtonUncheckedIcon', color: theme.palette.text.secondary, name: 'Offen' },
  submitted: {
    testId: 'HourglassEmptyIcon',
    color: theme.palette.primary.main,
    name: 'Eingereicht, wartet auf Bewertung',
  },
  scored: {
    testId: 'CheckCircleIcon',
    color: theme.palette.success.main,
    name: 'Bewertet, 3 von 5 Punkten',
  },
  stationDone: {
    testId: 'DoneAllIcon',
    color: theme.palette.success.main,
    name: 'Station abgeschlossen',
  },
  stationWaiting: {
    testId: 'HourglassEmptyIcon',
    color: theme.palette.primary.main,
    name: 'Station wartet auf Bewertung',
  },
  mediaRemoved: {
    testId: 'HideImageIcon',
    color: theme.palette.text.secondary,
    name: 'Medium entfernt',
  },
};

describe('deriveAnswerState', () => {
  it('derives the state from what exists, because an answer has no status field', () => {
    expect(deriveAnswerState(undefined)).toBe('open');
    expect(deriveAnswerState(null)).toBe('open');
    expect(deriveAnswerState({})).toBe('submitted');
    expect(deriveAnswerState({ is_scored: false })).toBe('submitted');
    expect(deriveAnswerState({ is_scored: true })).toBe('scored');
  });
});

// The state of a station follows its tasks: answered is not enough, each one needs a score.
describe('deriveStationState', () => {
  const derive = (ids: string[], answered: string[], scored: string[]) =>
    deriveStationState(ids, new Set(answered), new Set(scored));

  it('is open while a task has no answer, and without any task', () => {
    expect(derive([], [], [])).toBe('open');
    expect(derive(['a', 'b'], [], [])).toBe('open');
    expect(derive(['a', 'b'], ['a'], ['a'])).toBe('open');
  });

  it('waits while every task has an answer and at least one has no score', () => {
    expect(derive(['a', 'b'], ['a', 'b'], [])).toBe('waiting');
    expect(derive(['a', 'b'], ['a', 'b'], ['a'])).toBe('waiting');
  });

  it('is done when every task is scored', () => {
    expect(derive(['a', 'b'], ['a', 'b'], ['a', 'b'])).toBe('done');
  });
});

describe('the colours of the state model', () => {
  it('uses the approved values of the theme', () => {
    expect(theme.palette.text.secondary).toBe('#49454F');
    expect(theme.palette.primary.main).toBe('#1D47A4');
    expect(theme.palette.primary.dark).toBe('#002378');
    expect(theme.palette.success.main).toBe('#2e7d32');
    expect(WAITING_TONAL_BG).toBe('#E4EAF7');
  });

  it('gives the map marker the blue and the green of the theme, and its line the secondary text colour', () => {
    expect(STATION_MARKER_COLOR).toEqual({
      open: '#1D47A4',
      done: '#2e7d32',
      waiting: WAITING_TONAL_BG,
      waitingEdge: '#002378',
      leader: '#49454F',
    });
  });

  // The grey of a zero score comes from the model. The two values must hold
  // their contrast: text on the chip at 4.5 to 1, sign and border on white at
  // 3 to 1. The grey of the model is the secondary text colour of the theme.
  it('keeps the text of the grey zero chip at 4.5 to 1', () => {
    expect(contrast(ZERO_SCORED_TONAL_BG, theme.palette.text.secondary)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the grey sign and border on white at 3 to 1', () => {
    expect(contrast(theme.palette.text.secondary, '#FFFFFF')).toBeGreaterThanOrEqual(3);
  });
});

describe('AnswerStateIcon', () => {
  it.each(ANSWER_STATE_SIGNS)('%s: carries its icon, its colour and its name', (state) => {
    withTheme(<AnswerStateIcon state={state} points={3} maxPoints={5} />);

    const icon = screen.getByRole('img', { name: MODEL[state].name });
    expect(icon).toHaveAttribute('data-testid', MODEL[state].testId);
    expect(icon).not.toHaveAttribute('aria-hidden');
    expect(icon).toHaveStyle({ color: MODEL[state].color });
  });

  it.each(ANSWER_STATE_SIGNS)('%s: a decorative icon is hidden and has no name', (state) => {
    withTheme(<AnswerStateIcon state={state} decorative />);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    const icon = screen.getByTestId(MODEL[state].testId);
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(icon.querySelector('title')).toBeNull();
    // Hidden from assistive technology, still drawn in the colour of the state.
    expect(icon).toHaveStyle({ color: MODEL[state].color });
  });

  it('never draws the trophy, which means ranking only', () => {
    withTheme(
      <>
        {ANSWER_STATE_SIGNS.map((state) => (
          <AnswerStateIcon key={state} state={state} />
        ))}
      </>,
    );
    expect(screen.queryByTestId('EmojiEventsIcon')).not.toBeInTheDocument();
  });

  // Zero points are no success, so a scored sign takes the grey of the model.
  // Its name keeps the points.
  it('scored with zero points: the grey tick that still names the points', () => {
    withTheme(<AnswerStateIcon state="scored" points={0} maxPoints={10} />);

    const icon = screen.getByRole('img', { name: 'Bewertet, 0 von 10 Punkten' });
    expect(icon).toHaveAttribute('data-testid', 'CheckCircleIcon');
    expect(icon).toHaveStyle({ color: theme.palette.text.secondary });
  });

  // A sign that names no points stays green: other pages show it for a
  // finished grading.
  it('scored without points keeps the green tick', () => {
    withTheme(<AnswerStateIcon state="scored" />);

    expect(screen.getByTestId('CheckCircleIcon')).toHaveStyle({ color: theme.palette.success.main });
  });
});

describe('AnswerStateChip', () => {
  it('submitted: the blue tonal chip with the hourglass', () => {
    withTheme(<AnswerStateChip state="submitted" label="Unbewertet" />);

    const chip = screen.getByText('Unbewertet').closest('.MuiChip-root');
    expect(chip).toHaveStyle({
      backgroundColor: WAITING_TONAL_BG,
      color: theme.palette.primary.dark,
    });
    const icon = screen.getByTestId('HourglassEmptyIcon');
    expect(chip).toContainElement(icon);
    // The label says the state, so the icon stays silent.
    expect(icon).toHaveAttribute('aria-hidden', 'true');
  });

  it('scored: the filled success chip with the tick', () => {
    withTheme(<AnswerStateChip state="scored" label="Bewertet · 3/5" />);

    const chip = screen.getByText('Bewertet · 3/5').closest('.MuiChip-root');
    expect(chip).toHaveClass('MuiChip-colorSuccess');
    expect(chip).toHaveStyle({
      backgroundColor: theme.palette.success.main,
      color: theme.palette.success.contrastText,
    });
    expect(screen.getByTestId('CheckCircleIcon')).toHaveAttribute('aria-hidden', 'true');
  });

  // The label counts the answers only, so the icon says that the station is
  // finished. The list card announces the state once, through this name.
  it('stationDone: the filled success chip with the double tick, and the tick names the state', () => {
    withTheme(<AnswerStateChip state="stationDone" label="3 von 3 Aufgaben" />);

    const chip = screen.getByText('3 von 3 Aufgaben').closest('.MuiChip-root');
    expect(chip).toHaveClass('MuiChip-colorSuccess');
    const icon = screen.getByRole('img', { name: 'Station abgeschlossen' });
    expect(icon).toHaveAttribute('data-testid', 'DoneAllIcon');
    expect(chip).toContainElement(icon);
    expect(screen.getByText('3 von 3 Aufgaben')).not.toHaveAttribute('aria-hidden');
  });

  // The label counts answers only, so the icon says that the station waits.
  it('stationWaiting: the blue tonal chip with a named hourglass', () => {
    withTheme(<AnswerStateChip state="stationWaiting" label="2 von 2 Aufgaben" />);

    const chip = screen.getByText('2 von 2 Aufgaben').closest('.MuiChip-root');
    expect(chip).toHaveStyle({ backgroundColor: WAITING_TONAL_BG, color: theme.palette.primary.dark });
    const icon = screen.getByRole('img', { name: 'Station wartet auf Bewertung' });
    expect(icon).toHaveAttribute('data-testid', 'HourglassEmptyIcon');
    expect(chip).toContainElement(icon);
    expect(screen.getByText('2 von 2 Aufgaben')).not.toHaveAttribute('aria-hidden');
  });

  it('nameOnIcon: a bare "3 / 5" is announced once, through the name of the icon', () => {
    withTheme(
      <AnswerStateChip state="scored" nameOnIcon points={3} maxPoints={5} label="3 / 5" />,
    );

    expect(screen.getByRole('img', { name: 'Bewertet, 3 von 5 Punkten' })).toHaveAttribute(
      'data-testid',
      'CheckCircleIcon',
    );
    expect(screen.getByText('3 / 5')).toHaveAttribute('aria-hidden', 'true');
  });

  // Zero points are no success, so the chip takes the grey tonal of the model.
  // The text and its points stay.
  it('scored with zero points: the grey tonal chip with the tick', () => {
    withTheme(<AnswerStateChip state="scored" points={0} maxPoints={10} label="Bewertet · 0/10" />);

    const chip = screen.getByText('Bewertet · 0/10').closest('.MuiChip-root');
    expect(chip).not.toHaveClass('MuiChip-colorSuccess');
    expect(chip).toHaveStyle({
      backgroundColor: ZERO_SCORED_TONAL_BG,
      color: theme.palette.text.secondary,
    });
    expect(screen.getByTestId('CheckCircleIcon')).toHaveAttribute('aria-hidden', 'true');
  });

  it('scored with points keeps the filled success chip', () => {
    withTheme(<AnswerStateChip state="scored" points={3} maxPoints={5} label="Bewertet · 3/5" />);

    const chip = screen.getByText('Bewertet · 3/5').closest('.MuiChip-root');
    expect(chip).toHaveClass('MuiChip-colorSuccess');
    expect(chip).toHaveStyle({
      backgroundColor: theme.palette.success.main,
      color: theme.palette.success.contrastText,
    });
  });

  it('has no axe violations in any state', async () => {
    const { container } = withTheme(
      <main>
        {ANSWER_STATE_SIGNS.map((state) => (
          <AnswerStateIcon key={state} state={state} points={3} maxPoints={5} />
        ))}
        <AnswerStateChip state="submitted" label="Eingereicht" />
        <AnswerStateChip state="scored" label="Bewertet · 3/5" />
        <AnswerStateChip state="scored" nameOnIcon points={3} maxPoints={5} label="3 / 5" />
        <AnswerStateChip state="scored" points={0} maxPoints={5} label="Bewertet · 0/5" />
        <AnswerStateChip state="stationDone" label="3 von 3 Aufgaben" />
        <AnswerStateChip state="stationWaiting" label="3 von 3 Aufgaben" />
      </main>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
