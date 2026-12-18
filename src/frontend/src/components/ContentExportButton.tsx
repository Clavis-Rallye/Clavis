import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, CircularProgress } from '@mui/material';
import DownloadIcon from '@mui/icons-material/Download';
import { useAuth } from '../auth/useAuth';
import { contentExportErrorMessage, exportContent, type ContentKind } from '../api/contentTransfer';
import { downloadBlob } from '../utils/download';
import ConfirmDialog from './ConfirmDialog';

interface ContentExportButtonProps {
  kind: ContentKind;
  id: string;
  /** The page holds changes that are not saved: the download asks first. */
  unsavedChanges?: boolean;
  /** The page shows the message as its own ErrorAlert, and null takes it away. */
  onError: (message: string | null) => void;
}

/**
 * Downloads the content of a page as one file. While the file is built the
 * button is disabled and says that it works. Unsaved changes never reach the
 * file, so the page can say so before the download.
 */
const ContentExportButton: React.FC<ContentExportButtonProps> = ({
  kind,
  id,
  unsavedChanges,
  onError,
}) => {
  const { t } = useTranslation('content');
  const { user } = useAuth();
  const orgSlug = user?.organization_slug;
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const run = async () => {
    if (!orgSlug || busy) return;
    setBusy(true);
    onError(null);
    try {
      const { blob, fileName } = await exportContent(orgSlug, kind, id);
      // The fallback name holds no internal id: the person names the file by
      // what it holds, not by a row of the database.
      downloadBlob(fileName || `${kind}.zip`, blob);
    } catch (err) {
      onError(contentExportErrorMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleClick = () => {
    if (unsavedChanges) {
      setConfirmOpen(true);
      return;
    }
    void run();
  };

  return (
    <>
      <Button
        variant="outlined"
        startIcon={busy ? <CircularProgress size={18} aria-hidden="true" /> : <DownloadIcon />}
        disabled={busy}
        onClick={handleClick}
      >
        {t(busy ? 'transfer.export.busy' : 'transfer.export.button')}
      </Button>
      <ConfirmDialog
        open={confirmOpen}
        title={t('transfer.export.unsavedTitle')}
        message={t('transfer.export.unsavedMessage')}
        confirmLabel={t('transfer.export.unsavedConfirm')}
        onConfirm={() => {
          setConfirmOpen(false);
          void run();
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </>
  );
};

export default ContentExportButton;
