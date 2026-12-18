import React from 'react';
import { Avatar, Box } from '@mui/material';
import { AnswerStateIcon } from '../../components/AnswerState';
import { STATION_STATE_SIGN, WAITING_TONAL_BG, WAITING_TONAL_TEXT } from '../../utils/answerState';
import type { StationState } from '../../utils/answerState';
import {
  MARKER_SIGN_PATH,
  MARKER_SIGN_SIZE,
  markerCircleStyle,
  markerSignStyle,
} from './stationMarker';

interface Props {
  /** The route number of the station. */
  number: number;
  state: StationState;
}

// The same green as the chip and the map marker, and the tonal blue of
// everything that waits for scoring.
const BADGE_COLOR = {
  open: { bgcolor: 'primary.main', color: 'primary.contrastText' },
  waiting: { bgcolor: WAITING_TONAL_BG, color: WAITING_TONAL_TEXT },
  done: { bgcolor: 'success.main', color: 'success.contrastText' },
} as const;

/** The number of a station on its card, with the sign of its state at the corner. */
export const StationNumberBadge: React.FC<Props> = ({ number, state }) => (
  <Box sx={{ position: 'relative', flexShrink: 0 }}>
    <Avatar sx={{ width: 40, height: 40, fontWeight: 700, ...BADGE_COLOR[state] }}>{number}</Avatar>
    {state !== 'open' && (
      <Box
        data-testid={`station-${state}-avatar-badge`}
        sx={{
          position: 'absolute',
          top: -6,
          right: -8,
          width: 22,
          height: 22,
          borderRadius: '50%',
          ...BADGE_COLOR[state],
          border: '2px solid',
          borderColor: 'background.paper',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <AnswerStateIcon state={STATION_STATE_SIGN[state]} decorative inheritColor sx={{ fontSize: 14 }} />
      </Box>
    )}
  </Box>
);

/**
 * The marker of a station as it stands on the map, for use in a text. The sign
 * is only a picture here: the text around it names the state.
 */
export const StationMarkerBadge: React.FC<Props> = ({ number, state }) => (
  <span style={{ ...markerCircleStyle(state), display: 'block', flexShrink: 0 }}>
    {number}
    {state !== 'open' && (
      <svg
        data-testid={`station-${state}-badge`}
        aria-hidden="true"
        viewBox="0 0 24 24"
        width={MARKER_SIGN_SIZE}
        height={MARKER_SIGN_SIZE}
        style={markerSignStyle(state)}
      >
        <path d={MARKER_SIGN_PATH[state]} />
      </svg>
    )}
  </span>
);
