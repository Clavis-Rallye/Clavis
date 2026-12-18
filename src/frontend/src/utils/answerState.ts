import theme from '../theme';

/**
 * The state model of an answer.
 *
 * An answer has no status field. The state is derived from what exists:
 * no submission is open, a submission without a score is submitted, and a
 * submission with a score is scored. A score taken back makes the answer
 * submitted again. A wrong answer is scored with 0 points.
 */
export type AnswerState = 'open' | 'submitted' | 'scored';

/**
 * Every sign the state model knows. `stationDone` belongs to a station whose
 * tasks are all scored, `stationWaiting` to one whose tasks are all answered
 * and not all scored. `mediaRemoved` is an add-on to a submitted or scored
 * answer after a media purge.
 */
export type AnswerStateSign = AnswerState | 'stationDone' | 'stationWaiting' | 'mediaRemoved';

export const ANSWER_STATE_SIGNS: readonly AnswerStateSign[] = [
  'open',
  'submitted',
  'scored',
  'stationDone',
  'stationWaiting',
  'mediaRemoved',
];

/** The part of a submission that decides the state. */
interface ScoredFlag {
  is_scored?: boolean | null;
}

export const deriveAnswerState = (submission: ScoredFlag | null | undefined): AnswerState => {
  if (!submission) return 'open';
  return submission.is_scored === true ? 'scored' : 'submitted';
};

export type StationState = 'open' | 'waiting' | 'done';

/**
 * The state of a station, from its tasks. A station is finished only when
 * every task has its score, and a score of zero points is a score. A station
 * without tasks stays open.
 */
export const deriveStationState = (
  challengeIds: readonly string[],
  answeredIds: ReadonlySet<string>,
  scoredIds: ReadonlySet<string>,
): StationState => {
  if (challengeIds.length === 0 || !challengeIds.every((id) => answeredIds.has(id))) return 'open';
  return challengeIds.every((id) => scoredIds.has(id)) ? 'done' : 'waiting';
};

/** The sign of a station state. An open station has none. */
export const STATION_STATE_SIGN = {
  waiting: 'stationWaiting',
  done: 'stationDone',
} as const;

/** Theme tokens for the `sx` prop, one colour per sign. */
export const ANSWER_STATE_COLOR: Record<AnswerStateSign, string> = {
  // text.secondary, not `disabled`, so the empty circle stays visible.
  // `disabled` reaches only 1.6:1.
  open: 'text.secondary',
  submitted: 'primary.main',
  scored: 'success.main',
  stationDone: 'success.main',
  stationWaiting: 'primary.main',
  mediaRemoved: 'text.secondary',
};

/**
 * The tonal blue of everything that waits for scoring. The text colour
 * primary.dark (#002378) on this background reaches 11.5:1.
 */
export const WAITING_TONAL_BG = '#E4EAF7';
export const WAITING_TONAL_TEXT = 'primary.dark';

/** Text colour of the status line of an answer card. */
export const ANSWER_STATE_TEXT_COLOR: Record<AnswerState, string> = {
  open: 'text.secondary',
  submitted: WAITING_TONAL_TEXT,
  scored: 'success.main',
};

/** The grey of an answer scored with zero points. Zero is no success and no failure. */
export const ZERO_SCORED_COLOR = 'text.secondary';

/**
 * The background of the chip of an answer scored with zero points. The grey
 * of the model (#49454F) on this background reaches 7.2:1.
 */
export const ZERO_SCORED_TONAL_BG = '#E6E0E9';

/**
 * True where a scored answer carries zero points. Only a real 0 counts: an
 * answer without points names no score and keeps its colour.
 */
export const isZeroScored = (
  state: AnswerStateSign,
  points: number | null | undefined,
): boolean => state === 'scored' && points === 0;

/**
 * The colour of a sign with its points. Without `points` a scored sign stays
 * green, because other pages show it for a finished grading without naming
 * points.
 */
export const answerStateColor = (state: AnswerStateSign, points?: number): string =>
  isZeroScored(state, points) ? ZERO_SCORED_COLOR : ANSWER_STATE_COLOR[state];

/** The colour of the status line of an answer card with its points. */
export const answerStateTextColor = (state: AnswerState, points?: number): string =>
  isZeroScored(state, points) ? ZERO_SCORED_COLOR : ANSWER_STATE_TEXT_COLOR[state];

/** Translation key (namespace `runs`) of the screen reader name per sign. */
export const ANSWER_STATE_NAME_KEY: Record<AnswerStateSign, string> = {
  open: 'answerState.open',
  submitted: 'answerState.submitted',
  scored: 'answerState.scored',
  stationDone: 'answerState.stationDone',
  stationWaiting: 'answerState.stationWaiting',
  // The visible text already exists, so the name reuses it.
  mediaRemoved: 'participant.challenge.mediaRemoved',
};

/**
 * Raw colour values for surfaces that cannot read the theme, such as the HTML
 * of a Leaflet marker. They come from the theme, so the map and the list
 * share one blue and one green.
 */
export const STATION_MARKER_COLOR = {
  open: theme.palette.primary.main,
  done: theme.palette.success.main,
  waiting: WAITING_TONAL_BG,
  /** The border, number and sign of a waiting marker. The tonal blue alone is lost on a map. */
  waitingEdge: theme.palette.primary.dark,
  /** The line from a marker that had to move aside to the point of its station. */
  leader: theme.palette.text.secondary,
} as const;
