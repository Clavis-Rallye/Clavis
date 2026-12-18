import React from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, IconButton, Paper, Typography } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import IosShareIcon from '@mui/icons-material/IosShare';
import { useInstallHint } from '../hooks/useInstallHint';

/** The two steps in Safari, with a picture of its share icon. */
export const InstallSteps: React.FC = () => {
  const { t } = useTranslation('common');
  return (
    <Box component="ol" sx={{ m: 0, pl: 3 }}>
      <Typography component="li" variant="body1">
        {t('install.stepShare')} <IosShareIcon sx={{ verticalAlign: 'text-bottom' }} />
      </Typography>
      <Typography component="li" variant="body1">
        {t('install.stepAdd')}
      </Typography>
    </Box>
  );
};

/** Why to add the app, and the way to do it on this device. */
export const InstallOffer: React.FC<{ state: 'prompt' | 'ios' | 'none' }> = ({ state }) => {
  const { t } = useTranslation('common');
  const { install } = useInstallHint();
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1 }}>
      {state === 'none' ? (
        /* After a failed prompt no offer is left, but the reason stays. */
        <Typography variant="body1" role="status">
          {t('install.failed')}
        </Typography>
      ) : (
        <>
          <Typography variant="body1">{t('install.lead')}</Typography>
          {state === 'ios' ? (
            <InstallSteps />
          ) : (
            <Button variant="outlined" onClick={() => void install()} sx={{ minHeight: 44 }}>
              {t('install.button')}
            </Button>
          )}
        </>
      )}
    </Box>
  );
};

/** The card on the welcome page. It sits in the flow and takes no focus. */
const InstallHint: React.FC = () => {
  const { t } = useTranslation('common');
  const { hintState, closeHint, failed } = useInstallHint();
  // After a failed prompt the offer is gone, but the card says why.
  if (hintState === 'none' && !failed) return null;
  return (
    <Paper
      variant="outlined"
      sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, p: 2, overflowWrap: 'anywhere' }}
    >
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <InstallOffer state={hintState} />
      </Box>
      <IconButton
        aria-label={t('install.close')}
        onClick={closeHint}
        sx={{ width: 44, height: 44, mt: -1.5, mr: -1.5 }}
      >
        <CloseIcon fontSize="small" />
      </IconButton>
    </Paper>
  );
};

export default InstallHint;
