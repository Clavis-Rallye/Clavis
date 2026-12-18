import React, { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import {
  Box,
  Button,
  FormHelperText,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { createChallenge, createChallengeOnRallyeStation } from '../../api/content';
import { ApiError } from '../../api/client';
import { useAuth } from '../../auth/useAuth';
import type { ChallengeType, MultilingualString, ScoringRules } from '../../api/types';
import ErrorAlert from '../../components/ErrorAlert';
import MultilingualField, { type MultilingualFieldHandle } from '../../components/MultilingualField';
import ScoringRulesEditor from '../../components/ScoringRulesEditor';
import BackLink from '../../components/BackLink';
import { pruneScoringRules } from '../../utils/scoringRules';
import { CHALLENGE_TYPES } from '../../utils/challengeTypes';
import { isRichTextEmpty, optionalRichText } from '../../utils/richtext';
import SolutionField from '../../components/SolutionField';

// The ids wire the type group's ARIA to its caption and its error text.
const typeLabelId = 'challenge-type-group-label';
const typeErrorId = 'challenge-type-group-error';

const ChallengeCreate: React.FC = () => {
  const { user } = useAuth();
  const { t } = useTranslation('content');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // When launched from the rallye composition flow, the new challenge is
  // created AND matched to the station within the rallye in one call
  // (createChallengeOnRallyeStation).
  const rallyeId = searchParams.get('rallyeId');
  const rallyeStationId = searchParams.get('rallyeStationId');
  const composing = !!rallyeId && !!rallyeStationId;

  const [challengeType, setChallengeType] = useState<ChallengeType | null>(null);
  const [title, setTitle] = useState<MultilingualString>({});
  const [instructions, setInstructions] = useState<MultilingualString>({});
  const [scoringRules, setScoringRules] = useState<ScoringRules>({ max_points: 10 });
  const [duration, setDuration] = useState('');
  const [solution, setSolution] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Revealed together on an incomplete create click. The fields themselves
  // stay untouched until then.
  const [showErrors, setShowErrors] = useState(false);
  const typeGroupRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<MultilingualFieldHandle>(null);
  const instructionsRef = useRef<MultilingualFieldHandle>(null);

  const orgSlug = user?.organization_slug;
  const titleMissing = !title.de?.trim();
  const instructionsMissing = isRichTextEmpty(instructions.de);
  // The point field exists only for a chosen type, so an unchosen type must
  // not disable the button through the points check. The reveal on the
  // create click owns the missing-type message instead.
  const pointsTooLow = challengeType !== null && (scoringRules.max_points ?? 0) < 1;
  const canSubmit = !!orgSlug && !submitting && !pointsTooLow;
  const typeError = challengeType === null && showErrors;

  const backTo = composing ? `/rallyes/${rallyeId}` : '/challenges';

  const selectType = (next: ChallengeType) => {
    setChallengeType(next);
    // Switching type silently drops the previous type's scoring keys.
    // Without this, configuring a quiz and then saving as text
    // carries auto_approve along, where it does nothing. The form
    // claims the task scores itself and a coordinator waits forever.
    setScoringRules((rules) => pruneScoringRules(next, rules));
  };

  // The exclusive group reports null when its chosen button is clicked
  // again. A radio group never clears its choice, so that click is ignored.
  const handleTypeChange = (_: React.MouseEvent<HTMLElement>, next: ChallengeType | null) => {
    if (next !== null) selectType(next);
  };

  const focusMissingType = () => {
    typeGroupRef.current?.querySelector<HTMLElement>('[role="radio"]')?.focus();
  };

  // The arrow keys move focus to a neighbour radio and choose it. Space and
  // Enter need no code: the native buttons take them as clicks. The roving
  // tab stop follows the chosen radio, the first one before a choice.
  const handleTypeKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (!forward && !backward) return;
    const radios = typeGroupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]');
    if (!radios) return;
    const index = Array.from(radios).indexOf(event.target as HTMLElement);
    if (index === -1) return;
    // The group moves focus on arrow keys by itself, so it must not move twice.
    event.preventDefault();
    event.stopPropagation();
    const nextIndex = (index + (forward ? 1 : -1) + radios.length) % radios.length;
    radios[nextIndex].focus();
    selectType(CHALLENGE_TYPES[nextIndex]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orgSlug) return;
    if (challengeType === null || titleMissing || instructionsMissing) {
      setShowErrors(true);
      // Page order decides who gets the focus: type, then title, then instructions.
      if (challengeType === null) {
        focusMissingType();
      } else if (titleMissing) {
        titleRef.current?.focus();
      } else {
        instructionsRef.current?.focus();
      }
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const body = {
        challenge_type: challengeType,
        title,
        instructions,
        scoring_rules: scoringRules,
        time_estimate_minutes: duration ? parseInt(duration, 10) : null,
        suggested_solution: optionalRichText(solution),
      };
      if (composing && rallyeId && rallyeStationId) {
        await createChallengeOnRallyeStation(orgSlug, rallyeId, rallyeStationId, body);
        // rallyeStationId is the rallye-station link_id. RallyeDetail reads
        // ?open= to keep the station expanded after the round trip.
        navigate(`/rallyes/${rallyeId}?open=${rallyeStationId}`, {
          state: { challengeCreated: true },
        });
      } else {
        const challenge = await createChallenge(orgSlug, body);
        navigate(`/challenges/${challenge.id}`, { state: { created: true } });
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
      setSubmitting(false);
    }
  };

  return (
    <Box component="form" onSubmit={handleSubmit} noValidate>
      {/* The label names where the link goes. */}
      <BackLink
        to={backTo}
        label={composing ? t('station.detail.backToRallye') : t('challenge.detail.backToList')}
      />
      <Typography variant="h2" component="h1" gutterBottom>
        {t('challenge.create.title')}
      </Typography>
      {error && <ErrorAlert message={error} />}
      <Stack spacing={3} sx={{ mt: 3 }}>
        <Box>
          <Typography
            id={typeLabelId}
            variant="subtitle1"
            component="h2"
            gutterBottom
            sx={typeError ? { color: 'error.main' } : undefined}
          >
            {t('challenge.create.selectType')}
            <span aria-hidden="true"> *</span>
          </Typography>
          {/* A radio group for assistive technology: named by the caption
              above, announced as required, invalid while the error shows. */}
          <ToggleButtonGroup
            ref={typeGroupRef}
            value={challengeType}
            exclusive
            onChange={handleTypeChange}
            role="radiogroup"
            aria-labelledby={typeLabelId}
            aria-required="true"
            aria-invalid={typeError}
            aria-describedby={typeError ? typeErrorId : undefined}
            // The row of task kinds is wider than a phone: it scrolls inside itself and never
            // widens the page. The buttons keep their size, a focused one scrolls into view.
            // The buttons turn the error colour with the caption, and without
            // an error they keep their default look.
            sx={{
              maxWidth: '100%',
              overflowX: 'auto',
              '& .MuiToggleButton-root': {
                flexShrink: 0,
                ...(typeError ? { borderColor: 'error.main' } : {}),
              },
            }}
          >
            {CHALLENGE_TYPES.map((type, index) => (
              <ToggleButton
                key={type}
                value={type}
                // The radios are native buttons inside the form: without this
                // they would submit it instead of just choosing.
                type="button"
                role="radio"
                aria-checked={challengeType === type}
                // A radio tells its state through aria-checked, so the
                // toggle's aria-pressed must not go along.
                aria-pressed={undefined}
                tabIndex={challengeType === type || (challengeType === null && index === 0) ? 0 : -1}
                onKeyDown={handleTypeKeyDown}
              >
                {t(`challenge.types.${type}`)}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
          {typeError && (
            <FormHelperText id={typeErrorId} error sx={{ mt: 0.75 }}>
              {t('challenge.create.typeRequiredHint')}
            </FormHelperText>
          )}
        </Box>

        <MultilingualField
          ref={titleRef}
          value={title}
          onChange={setTitle}
          label={t('challenge.create.titleLabel')}
          required
          showErrors={showErrors}
        />

        <MultilingualField
          ref={instructionsRef}
          value={instructions}
          onChange={setInstructions}
          label={t('challenge.create.instructionsLabel')}
          required
          richText
          showErrors={showErrors}
        />

        <TextField
          label={t('challenge.create.durationLabel')}
          value={duration}
          onChange={(e) => setDuration(e.target.value)}
          type="number"
          slotProps={{ htmlInput: { min: 0 } }}
          sx={{ maxWidth: 240 }}
        />

        {challengeType !== null && (
          <ScoringRulesEditor
            value={scoringRules}
            onChange={setScoringRules}
            challengeType={challengeType}
          />
        )}

        <SolutionField value={solution} onChange={setSolution} disabled={submitting} />

        <Stack direction="row" spacing={2} sx={{ justifyContent: 'flex-end' }}>
          <Button variant="outlined" onClick={() => navigate(backTo)} disabled={submitting}>
            {t('actions.cancel', { ns: 'common' })}
          </Button>
          <Button type="submit" variant="contained" disabled={!canSubmit}>
            {t('challenge.create.submit')}
          </Button>
        </Stack>
      </Stack>
    </Box>
  );
};

export default ChallengeCreate;
