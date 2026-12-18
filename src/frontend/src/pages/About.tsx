import React from 'react';
import { useTranslation } from 'react-i18next';
import AboutContent from '../components/AboutContent';
import LegalShell from './legal/LegalShell';

/** The public page `/about`, in the frame of the legal pages. */
const About: React.FC = () => {
  const { t } = useTranslation('common');
  return (
    // The content shows the operator's notice, so the frame shows no second one.
    <LegalShell title={t('pageTitle.about')} showOperatorNotice={false}>
      <AboutContent />
    </LegalShell>
  );
};

export default About;
