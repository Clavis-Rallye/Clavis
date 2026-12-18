import React from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Box, Link, Stack, Typography } from '@mui/material';
import { useOperatorNotice } from '../config/operatorNotice';
import OperatorNotice from './OperatorNotice';
import { InstallOffer } from './InstallHint';
import { useInstallHint } from '../hooks/useInstallHint';

const SOURCE_URL = 'https://github.com/Clavis-Rallye/Clavis';

interface AboutContentProps {
  /** `h2` on a page, `h3` below the title of a dialog. */
  headingComponent?: 'h2' | 'h3';
}

/**
 * What this app is: the operator's notice, when there is one, the offer to put
 * the app on the home screen, where the device can, and the origin of the
 * software. The origin comes from the locale files alone, so no
 * setting, brand name or notice of an installation changes or hides it.
 */
const AboutContent: React.FC<AboutContentProps> = ({ headingComponent = 'h2' }) => {
  const { t } = useTranslation('common');
  const notice = useOperatorNotice();
  const { state: installState, failed: installFailed } = useInstallHint();
  return (
    // Long addresses and names must wrap, never widen a narrow screen.
    <Stack spacing={4} sx={{ overflowWrap: 'anywhere' }}>
      {notice && (
        <Box>
          <Typography variant="h4" component={headingComponent}>
            {t('operatorNotice.label')}
          </Typography>
          <OperatorNotice size="body1" align="start" sx={{ pt: 1 }} />
        </Box>
      )}
      {/* The section stays after a failed prompt, so the reason can show. */}
      {(installState !== 'none' || installFailed) && (
        <Box>
          <Typography variant="h4" component={headingComponent} sx={{ mb: 1 }}>
            {t('install.heading')}
          </Typography>
          <InstallOffer state={installState} />
        </Box>
      )}
      <Box>
        <Typography variant="h4" component={headingComponent} sx={{ mb: 1 }}>
          {t('about.softwareHeading')}
        </Typography>
        <Typography variant="body1">{t('about.builtOn')}</Typography>
        <Typography variant="body1">{t('about.licence')}</Typography>
        <Link
          href={SOURCE_URL}
          target="_blank"
          rel="noopener noreferrer"
          variant="body1"
          underline="always"
          sx={{ display: 'inline-flex', alignItems: 'center', minHeight: 44 }}
        >
          {t('about.source')}
        </Link>
        <Typography variant="body1" sx={{ mb: 2 }}>
          {t('about.version', { version: __APP_VERSION__ })}
        </Typography>
        <Typography variant="body1">
          {/* The English text keeps some German names and marks them. */}
          <Trans t={t} i18nKey="about.credits" components={{ de: <span lang="de" /> }} />
        </Typography>
      </Box>
    </Stack>
  );
};

export default AboutContent;
