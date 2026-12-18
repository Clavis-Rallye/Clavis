import React, { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from '@mui/material';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import { useAuth } from '../auth/useAuth';
import {
  contentImportErrorMessage,
  importContent,
  previewContentImport,
  type ContentImportResult,
  type ContentKind,
  type ContentPreview,
} from '../api/contentTransfer';
import { localeLabel, localizedText } from '../i18n/contentLocales';
import ErrorAlert from './ErrorAlert';

interface ContentImportDialogProps {
  open: boolean;
  /** The kind of the list that opened the dialog. A different kind is said aloud. */
  openedFrom: ContentKind;
  onCancel: () => void;
  onImported: (result: ContentImportResult) => void;
}

/** The stages of the dialog: a file is picked, checked, shown or imported. */
type Stage = 'pick' | 'checking' | 'preview' | 'importing';

// The native file input, hidden from the eye but in the tab order: the
// keyboard chooses the file with Enter and a screen reader announces the
// field. Focused, it steps into view so the focus stays visible.
const fileInputSx = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  p: 0,
  m: 0,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
  '&:focus': { width: 'auto', height: 'auto', clip: 'auto', p: 1 },
} as const;

/**
 * Imports a content file. The dialog picks the file, shows what it holds and
 * imports it only after the person confirms. While a request runs, the dialog
 * cannot be closed by accident.
 */
const ContentImportDialog: React.FC<ContentImportDialogProps> = ({
  open,
  openedFrom,
  onCancel,
  onImported,
}) => {
  const { t, i18n } = useTranslation('content');
  const { user } = useAuth();
  const orgSlug = user?.organization_slug;
  const uiLang = i18n.resolvedLanguage ?? i18n.language;

  const [stage, setStage] = useState<Stage>('pick');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ContentPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Drops the answer of a preview for a file that was replaced.
  const requestRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const titleId = useId();

  const busy = stage === 'checking' || stage === 'importing';

  const handleFile = (chosen: File) => {
    if (!orgSlug || stage === 'importing') return;
    const requestId = ++requestRef.current;
    setFile(chosen);
    setPreview(null);
    setError(null);
    setStage('checking');
    previewContentImport(orgSlug, chosen).then(
      (result) => {
        // A file that was replaced in the meantime has nothing to say.
        if (requestId !== requestRef.current) return;
        setPreview(result);
        setStage('preview');
      },
      (err: unknown) => {
        if (requestId !== requestRef.current) return;
        setFile(null);
        setStage('pick');
        setError(contentImportErrorMessage(err, t));
      },
    );
  };

  const handleImport = async () => {
    if (!orgSlug || !file || stage !== 'preview') return;
    setStage('importing');
    setError(null);
    try {
      const result = await importContent(orgSlug, file);
      onImported(result);
    } catch (err) {
      // The preview still fits the file, so the person can try again.
      setStage('preview');
      setError(contentImportErrorMessage(err, t));
    }
  };

  // Back to the pick step, empty-handed.
  const reset = () => {
    requestRef.current += 1;
    setStage('pick');
    setFile(null);
    setPreview(null);
    setError(null);
  };

  const title = preview ? localizedText(preview.title, uiLang) : '';
  // The rows of the preview: only the numbers that fit the kind. A station
  // file holds no tasks, a challenge file no stations.
  const rows: [string, string][] = [];
  if (preview && preview.kind !== 'challenge') {
    rows.push([t('transfer.import.stationsLabel'), String(preview.stations)]);
  }
  if (preview && preview.kind !== 'station') {
    rows.push([t('transfer.import.tasksLabel'), String(preview.challenges)]);
  }
  if (preview) {
    rows.push([t('transfer.import.imagesLabel'), String(preview.images)]);
    rows.push([
      t('transfer.import.languagesLabel'),
      preview.languages.map((code) => localeLabel(code, uiLang)).join(', '),
    ]);
  }

  const showsPreview = stage === 'preview' || stage === 'importing';

  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onCancel}
      maxWidth="sm"
      fullWidth
      aria-labelledby={titleId}
      // Reopening starts from the beginning. The reset waits for the closing
      // animation, so the content does not change while it fades out.
      slotProps={{ transition: { onExited: reset } }}
    >
      <DialogTitle id={titleId}>{t('transfer.import.title')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {error && <ErrorAlert message={error} />}
          {showsPreview && preview ? (
            <Stack spacing={1.5}>
              <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <Chip size="small" label={t(`transfer.kind.${preview.kind}`)} />
                {/* A long word in a title never widens the dialog. */}
                <Typography variant="h6" component="p" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  {title || t('transfer.import.untitled')}
                </Typography>
              </Stack>
              <Box component="dl" sx={{ m: 0 }}>
                {rows.map(([label, value]) => (
                  <Box key={label} sx={{ display: 'flex', gap: 2, alignItems: 'baseline', py: 0.25 }}>
                    <Typography
                      component="dt"
                      variant="body2"
                      sx={{ color: 'text.secondary', minWidth: 110, flexShrink: 0 }}
                    >
                      {label}
                    </Typography>
                    <Typography component="dd" variant="body1" sx={{ m: 0 }}>
                      {value}
                    </Typography>
                  </Box>
                ))}
              </Box>
              {preview.languages_not_enabled.length > 0 && (
                <Alert severity="info">
                  {t('transfer.import.notEnabled', {
                    languages: preview.languages_not_enabled
                      .map((code) => localeLabel(code, uiLang))
                      .join(', '),
                  })}
                </Alert>
              )}
              {preview.kind !== openedFrom && (
                <Alert severity="info">
                  {t(`transfer.import.otherKind.${preview.kind}`)}
                </Alert>
              )}
            </Stack>
          ) : (
            <>
              {stage === 'checking' && (
                <Stack role="status" direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                  {/* The text beside it says what happens. */}
                  <CircularProgress size={18} aria-hidden="true" />
                  <Typography variant="body2">{t('transfer.import.checking')}</Typography>
                </Stack>
              )}
              <Typography variant="body2">{t('transfer.import.fileHint')}</Typography>
              <Box>
                <Button
                  variant="outlined"
                  startIcon={<UploadFileIcon />}
                  onClick={() => inputRef.current?.click()}
                >
                  {t('transfer.import.chooseFile')}
                </Button>
                <Box
                  component="input"
                  type="file"
                  accept=".zip"
                  ref={inputRef}
                  aria-label={t('transfer.import.fileLabel')}
                  onChange={(e) => {
                    const chosen = e.target.files?.[0];
                    // Reset, so the same file can be picked again after an error.
                    e.target.value = '';
                    if (chosen) handleFile(chosen);
                  }}
                  sx={fileInputSx}
                />
              </Box>
            </>
          )}
        </Stack>
      </DialogContent>
      <DialogActions
        disableSpacing
        sx={{ flexWrap: 'wrap', gap: 1, justifyContent: { xs: 'flex-start', sm: 'flex-end' } }}
      >
        {showsPreview && (
          <Button onClick={reset} disabled={busy}>
            {t('transfer.import.chooseOther')}
          </Button>
        )}
        {showsPreview && (
          <Button variant="contained" onClick={() => void handleImport()} disabled={busy}>
            {stage === 'importing' && <CircularProgress size={16} aria-hidden="true" sx={{ mr: 1 }} />}
            {t('transfer.import.confirm')}
          </Button>
        )}
        <Button onClick={onCancel} disabled={busy}>
          {t('actions.cancel', { ns: 'common' })}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default ContentImportDialog;
