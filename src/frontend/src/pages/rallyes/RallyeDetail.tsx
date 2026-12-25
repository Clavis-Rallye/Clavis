import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { excerpt } from '../../utils/richtext';
import { Link as RouterLink, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { dirAttr, localizedText, resolveLocalized } from '../../i18n/contentLocales';
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Collapse,
  Divider,
  FormControlLabel,
  IconButton,
  Link,
  Stack,
  Switch,
  Tooltip,
  Typography,
  Snackbar,
  SnackbarContent,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import FileCopyOutlinedIcon from '@mui/icons-material/FileCopyOutlined';
import LinkIcon from '@mui/icons-material/Link';
import DeleteIcon from '@mui/icons-material/Delete';
import DragIndicatorIcon from '@mui/icons-material/DragIndicator';
import EditIcon from '@mui/icons-material/Edit';
import ErrorOutlinedIcon from '@mui/icons-material/ErrorOutlined';
import EmojiEventsOutlinedIcon from '@mui/icons-material/EmojiEventsOutlined';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import PlaceIcon from '@mui/icons-material/Place';
import ScheduleIcon from '@mui/icons-material/Schedule';
import {
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { restrictToVerticalAxis, restrictToParentElement } from '@dnd-kit/modifiers';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  copyRallyeStation,
  copyRallyeStationChallenge,
  deleteRallye,
  duplicateRallye,
  getRallye,
  importChallengeToRallyeStation,
  importStation,
  listRallyeStationChallenges,
  listRallyeStations,
  reorderRallyeStationChallenges,
  reorderStations,
  unlinkRallyeStationChallenge,
  unlinkStation,
  updateRallye,
} from '../../api/content';
import { ApiError } from '../../api/client';
import { RALLYE_DRAFT_PREFIX, rallyeDraftMemory } from '../../auth/AuthContext';
import { useAuth } from '../../auth/useAuth';
import type {
  MultilingualString,
  Rallye,
  RallyeStationChallengeLink,
  RallyeStationLink,
} from '../../api/types';
import ConfirmDialog from '../../components/ConfirmDialog';
import ErrorAlert from '../../components/ErrorAlert';
import LoadingSpinner from '../../components/LoadingSpinner';
import MultilingualField, { type MultilingualFieldHandle } from '../../components/MultilingualField';
import SafeHtml from '../../components/SafeHtml';
import BackLink from '../../components/BackLink';
import AddChoiceDialog from '../../components/AddChoiceDialog';
import ContentExportButton from '../../components/ContentExportButton';
import ImportStationDialog from '../../components/ImportStationDialog';
import ImportChallengeDialog from '../../components/ImportChallengeDialog';
import { sortableA11y } from '../../components/sortableA11y';

type DialogKind = 'delete' | 'duplicate' | null;

// The codes of the API when it refuses to publish.
const PUBLISH_REFUSALS = ['RALLYE_HAS_NO_STATIONS', 'RALLYE_STATION_WITHOUT_CHALLENGE'];

// Ids that let the focus move to a station after a refused publish.
const stationCardId = (linkId: string) => `station-${linkId}`;
const stationToggleId = (linkId: string) => `station-toggle-${linkId}`;
const stationAddTaskId = (linkId: string) => `station-add-task-${linkId}`;

// The task preview resolves in the current content language first
// (resolveLocalized already falls through de/en and empty strings), and when
// none of those has text, in the first stored language that does.
const resolveTaskText = (
  ml: MultilingualString,
  activeLang: string,
): { text: string; locale: string | null } => {
  const resolved = resolveLocalized(ml, activeLang);
  if (resolved.text.trim()) return resolved;
  const first = Object.entries(ml ?? {}).find(([, v]) => typeof v === 'string' && v.trim());
  return first ? { text: first[1], locale: first[0] } : resolved;
};

// --------------------------------------------------------------------------
// The draft of the trip to "Neue Aufgabe erstellen": the page leaves for the
// task form, and what the creator typed but did not save travels in
// sessionStorage, or in memory when the storage fails. The page takes the draft
// back when the same user opens the same rallye again, and removes it then.
// --------------------------------------------------------------------------
// Long enough to write a task, short enough that a trip the creator gave up
// does not bring old text back much later.
const DRAFT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

// The title and the description save themselves this long after the last change.
const AUTOSAVE_DELAY_MS = 1000;

interface RallyeDraft {
  title: MultilingualString;
  description: MultilingualString;
  published: boolean;
  // The rallye state the draft was built on. A draft that predates a save the
  // server saw is old and stays unused.
  updated_at: string;
  stored_at: number;
}

function storeRallyeDraft(key: string, draft: Omit<RallyeDraft, 'stored_at'>): void {
  const raw = JSON.stringify({ ...draft, stored_at: Date.now() });
  try {
    sessionStorage.setItem(key, raw);
    rallyeDraftMemory.delete(key);
  } catch {
    rallyeDraftMemory.set(key, raw);
  }
}

/**
 * Returns the draft under this key and removes it, so it applies once. Null
 * when none is stored, when the draft is too old, or when the rallye was saved
 * on the server since the draft was stored.
 */
function takeRallyeDraft(key: string, rallye: Rallye): RallyeDraft | null {
  // A draft in memory is newer than one the storage could not replace.
  let raw = rallyeDraftMemory.get(key) ?? null;
  rallyeDraftMemory.delete(key);
  try {
    raw ??= sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
  } catch {
    // Blocked storage: only the draft in memory counts.
  }
  if (raw === null) return null;
  try {
    const draft = JSON.parse(raw) as RallyeDraft;
    const recent = Date.now() - draft.stored_at <= DRAFT_MAX_AGE_MS;
    return recent && draft.updated_at === rallye.updated_at ? draft : null;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------
// Challenge row (inside an expanded station): drag handle + remove.
// --------------------------------------------------------------------------
// The library stays shared, and the rallye editor shows it without explaining
// it. An item in more than one rallye carries a chip with the count, which
// opens its page with the usage list, and an action that gives this rallye its
// own copy.
const SharedActions: React.FC<{
  count: number;
  onOpen: () => void;
  onEditCopy: () => void;
}> = ({ count, onOpen, onEditCopy }) => {
  const { t } = useTranslation('content');
  if (count < 2) return null;
  return (
    <>
      <Tooltip title={t('composition.sharedTooltip', { count })}>
        <Chip
          size="small"
          variant="outlined"
          icon={<LinkIcon fontSize="small" />}
          label={t('composition.sharedIn', { count })}
          onClick={onOpen}
          sx={{ alignSelf: 'center' }}
        />
      </Tooltip>
      <Tooltip title={t('composition.editAsCopy')}>
        <IconButton aria-label={t('composition.editAsCopy')} onClick={onEditCopy}>
          <FileCopyOutlinedIcon fontSize="small" />
        </IconButton>
      </Tooltip>
    </>
  );
};

interface SortableChallengeRowProps {
  link: RallyeStationChallengeLink;
  index: number;
  label: string;
  typeLabel: string;
  metrics?: string;
  taskText: string;
  orgSlug: string | undefined;
  taskDir?: 'rtl';
  taskLabel: string;
  taskToggleLabel: string;
  onRemove: () => void;
  onOpen: () => void;
  onEditCopy: () => void;
  dragHandleLabel: string;
  removeLabel: string;
  editLabel: string;
}

const SortableChallengeRow: React.FC<SortableChallengeRowProps> = ({
  link,
  index,
  label,
  typeLabel,
  metrics,
  taskText,
  orgSlug,
  taskDir,
  taskLabel,
  taskToggleLabel,
  onRemove,
  onOpen,
  onEditCopy,
  dragHandleLabel,
  removeLabel,
  editLabel,
}) => {
  const [taskOpen, setTaskOpen] = useState(false);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: link.challenge.id,
  });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  return (
    <Box
      ref={setNodeRef}
      style={style}
      aria-roledescription="sortable item"
      sx={{ borderTop: 1, borderColor: 'divider' }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          pl: 4,
          pr: 1,
          py: 1,
          '&:hover': { bgcolor: 'action.selected' },
        }}
      >
        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
          <Typography variant="body2" noWrap>
            {`${index + 1}. ${label}`}
          </Typography>
          {metrics && (
            <Typography variant="caption" color="text.secondary">
              {metrics}
            </Typography>
          )}
        </Box>
        <Chip label={typeLabel} size="small" />
        <SharedActions count={link.challenge.usage_count ?? 0} onOpen={onOpen} onEditCopy={onEditCopy} />
        {/* The station row has this button too. Without it, one would have to
            find the task under "Aufgaben" in the sidebar to edit it. */}
        <IconButton aria-label={editLabel} onClick={onOpen}>
          <EditIcon fontSize="small" />
        </IconButton>
        {taskText && (
          <IconButton
            aria-label={taskToggleLabel}
            aria-expanded={taskOpen}
            onClick={() => setTaskOpen((v) => !v)}
          >
            {taskOpen ? (
              <ExpandLessIcon fontSize="small" />
            ) : (
              <ExpandMoreIcon fontSize="small" />
            )}
          </IconButton>
        )}
        <IconButton aria-label={removeLabel} color="error" onClick={onRemove}>
          <DeleteIcon fontSize="small" />
        </IconButton>
        <IconButton
          aria-label={dragHandleLabel}
          {...attributes}
          {...listeners}
          sx={{ cursor: 'grab', touchAction: 'none' }}
        >
          <DragIndicatorIcon fontSize="small" />
        </IconButton>
      </Box>
      {/* Read-only task preview. SafeHtml sanitises the
          stored rich text; the preview carries no editable control. */}
      <Collapse in={taskOpen} timeout="auto" unmountOnExit>
        <Box sx={{ px: 4, pb: 1.5, bgcolor: 'action.hover' }}>
          <Typography
            variant="caption"
            sx={{ color: 'text.secondary', fontWeight: 600, display: 'block' }}
          >
            {taskLabel}
          </Typography>
          <SafeHtml html={taskText} orgSlug={orgSlug} dir={taskDir} />
        </Box>
      </Collapse>
    </Box>
  );
};

// --------------------------------------------------------------------------
// Station row: expandable; carries its own challenge list/dnd.
// --------------------------------------------------------------------------
interface SortableStationRowProps {
  link: RallyeStationLink;
  index: number;
  label: string;
  secondary?: string;
  missingTask: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onRemove: () => void;
  onAddChallenge: () => void;
  onEditCopy: () => void;
  dragHandleLabel: string;
  removeLabel: string;
  expandLabel: string;
  children: React.ReactNode;
}

// The station row at 320 px: five icon buttons that cannot shrink would take
// the whole width and leave the name 0 px. Below sm the row wraps and the
// buttons take a line of their own under the name. From sm on it is one line.
// The DOM order, and so the keyboard order, does not change.
const stationRowSx = {
  display: 'flex',
  alignItems: 'center',
  gap: 2,
  rowGap: { xs: 0.5, sm: 2 },
  flexWrap: { xs: 'wrap', sm: 'nowrap' },
  px: 2,
  py: 1.5,
} as const;
const stationActionsSx = {
  flexShrink: 0,
  flexBasis: { xs: '100%', sm: 'auto' },
  justifyContent: { xs: 'flex-end', sm: 'flex-start' },
} as const;

// Presentational station header (badge + name/address + metric columns).
// Shared by the sortable row and the drag overlay so the drag preview keeps
// the exact same look and size.
const StationHeaderContent: React.FC<{
  link: RallyeStationLink;
  index: number;
  label: string;
  secondary?: string;
  missingTaskId?: string;
}> = ({ link, index, label, secondary, missingTaskId }) => {
  const { t } = useTranslation('content');
  const metric = (labelText: string, value: number, icon?: React.ReactNode) => (
    <Stack spacing={0.25} sx={{ alignItems: 'center', minWidth: 72 }}>
      <Typography variant="caption" color="text.secondary" noWrap>
        {labelText}
      </Typography>
      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
        {icon}
        <Typography variant="h6" component="span" sx={{ fontWeight: 600, lineHeight: 1 }}>
          {value}
        </Typography>
      </Stack>
    </Stack>
  );
  return (
    <>
      <Box
        sx={{
          flexShrink: 0,
          width: 32,
          height: 32,
          borderRadius: '50%',
          bgcolor: 'primary.main',
          color: 'primary.contrastText',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontWeight: 600,
          fontSize: '0.95rem',
        }}
      >
        {index + 1}
      </Box>
      <Box sx={{ flexGrow: 1, minWidth: 0 }}>
        {/* subtitle1 defaults to an h6 element (MUI's mapping), jumping levels
            under the page's h1 and the section's h2. The component prop sets
            h3 and the variant keeps the look. */}
        <Typography variant="subtitle1" component="h3" noWrap sx={{ fontWeight: 500 }}>
          {label}
        </Typography>
        {secondary && (
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', minWidth: 0 }}>
            <PlaceIcon sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />
            <Typography variant="body2" color="text.secondary" noWrap>
              {secondary}
            </Typography>
          </Stack>
        )}
        {/* Icon and words, so the colour is not the only sign. */}
        {missingTaskId && (
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', color: 'error.main' }}>
            <ErrorOutlinedIcon sx={{ fontSize: 16 }} />
            <Typography id={missingTaskId} variant="body2">
              {t('composition.noTask')}
            </Typography>
          </Stack>
        )}
      </Box>
      <Stack
        direction="row"
        spacing={3}
        sx={{ display: { xs: 'none', sm: 'flex' }, flexShrink: 0 }}
      >
        {metric(t('composition.colChallenges'), link.challenge_count)}
        {metric(
          t('composition.colPoints'),
          link.total_points,
          <EmojiEventsOutlinedIcon sx={{ fontSize: 18, color: 'primary.main' }} />,
        )}
        {metric(
          t('composition.colTime'),
          link.total_duration_minutes,
          <ScheduleIcon sx={{ fontSize: 18, color: 'primary.main' }} />,
        )}
      </Stack>
    </>
  );
};

const SortableStationRow: React.FC<SortableStationRowProps> = ({
  link,
  index,
  label,
  secondary,
  missingTask,
  expanded,
  onToggle,
  onOpen,
  onRemove,
  onAddChallenge,
  onEditCopy,
  dragHandleLabel,
  removeLabel,
  expandLabel,
  children,
}) => {
  const { t } = useTranslation('content');
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: link.station.id,
  });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  };
  const missingTaskId = missingTask ? `station-no-task-${link.link_id}` : undefined;
  // While this row is the one being dragged it is hidden (opacity 0) but keeps
  // its real height as the placeholder; a faithful clone is rendered in the
  // DragOverlay, so the layout doesn't shift and nothing squashes/stretches.
  return (
    <Card
      ref={setNodeRef}
      id={stationCardId(link.link_id)}
      style={style}
      variant="outlined"
      sx={{
        mb: 1.5,
        borderRadius: 2,
        opacity: isDragging ? 0 : 1,
        ...(missingTask && { borderColor: 'error.main', borderWidth: 2 }),
      }}
    >
      <Box sx={stationRowSx}>
        <StationHeaderContent
          link={link}
          index={index}
          label={label}
          secondary={secondary}
          missingTaskId={missingTaskId}
        />
        <Stack direction="row" spacing={0.5} sx={stationActionsSx}>
          <SharedActions count={link.station.usage_count ?? 0} onOpen={onOpen} onEditCopy={onEditCopy} />
          {/* Two stations carry the same wording, so each name holds the title. */}
          <IconButton aria-label={`${removeLabel}: ${label}`} color="error" onClick={onRemove}>
            <DeleteIcon fontSize="small" />
          </IconButton>
          <IconButton aria-label={`${t('composition.editStation')}: ${label}`} onClick={onOpen}>
            <EditIcon fontSize="small" />
          </IconButton>
          {/* One name per station: the wording plus the station's title. */}
          <IconButton
            id={stationToggleId(link.link_id)}
            aria-label={`${expandLabel}: ${label}`}
            aria-describedby={missingTaskId}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            {expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          </IconButton>
          <IconButton
            aria-label={dragHandleLabel}
            {...attributes}
            {...listeners}
            sx={{ cursor: 'grab', touchAction: 'none' }}
          >
            <DragIndicatorIcon />
          </IconButton>
        </Stack>
      </Box>
      <Collapse in={expanded} timeout="auto" unmountOnExit>
        <Box sx={{ pb: 1, bgcolor: 'action.hover' }}>
          {children}
          <Button
            id={stationAddTaskId(link.link_id)}
            aria-describedby={missingTaskId}
            size="small"
            startIcon={<AddIcon />}
            onClick={onAddChallenge}
            sx={{ mt: 1, ml: 4 }}
          >
            {t('composition.addChallenge')}
          </Button>
        </Box>
      </Collapse>
    </Card>
  );
};

const RallyeDetail: React.FC = () => {
  const { rallyeId } = useParams<{ rallyeId: string }>();
  const { user } = useAuth();
  const { t, i18n } = useTranslation('content');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const arrival = useLocation().state as {
    created?: boolean;
    challengeCreated?: boolean;
    imported?: boolean;
  } | null;
  // Set by ChallengeCreate's create-and-link round trip and by a station's own
  // "back" link: the rallye-station whose challenge list should stay open.
  const openLinkId = searchParams.get('open');

  const [rallye, setRallye] = useState<Rallye | null>(null);
  const [links, setLinks] = useState<RallyeStationLink[]>([]);
  // The rallye whose station list the page applied first. A read that a newer
  // one overtook never sets it.
  const [listedRallyeId, setListedRallyeId] = useState<string | null>(null);
  const [title, setTitle] = useState<MultilingualString>({});
  const [description, setDescription] = useState<MultilingualString>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A short word after a save or the publish switch. It names the
  // publication when the save changed it.
  // RallyeCreate and ChallengeCreate navigate here with a state, so the page
  // that follows says what happened (the pattern of StationDetail).
  const [notice, setNotice] = useState<string | null>(() =>
    arrival?.created
      ? t('rallye.create.success')
      : arrival?.challengeCreated
        ? t('challenge.create.success')
        : arrival?.imported
          ? t('transfer.import.imported.rallye')
          : null,
  );
  // "Als Kopie bearbeiten" asks first.
  const [copyTarget, setCopyTarget] = useState<RallyeStationLink | null>(null);
  const [saving, setSaving] = useState(false);
  // The publish switch is a field of the form: it moves this value and
  // "Speichern" sends it. `rallye.is_published` stays what the server holds.
  const [published, setPublished] = useState(false);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [activeStationId, setActiveStationId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [toUnlink, setToUnlink] = useState<RallyeStationLink | null>(null);
  const [unlinking, setUnlinking] = useState(false);

  // Per-station challenge state, keyed by the rallye-station link_id.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [challenges, setChallenges] = useState<Record<string, RallyeStationChallengeLink[]>>({});
  const [reorderingChallenges, setReorderingChallenges] = useState<Record<string, boolean>>({});
  // The rallye-station currently importing/adding a challenge.
  const [addChallengeFor, setAddChallengeFor] = useState<RallyeStationLink | null>(null);
  const [importChallengeFor, setImportChallengeFor] = useState<RallyeStationLink | null>(null);
  const [toUnlinkChallenge, setToUnlinkChallenge] = useState<{
    station: RallyeStationLink;
    challenge: RallyeStationChallengeLink;
  } | null>(null);
  const [unlinkingChallenge, setUnlinkingChallenge] = useState(false);
  // Revealed on an incomplete save click. The field itself stays untouched
  // until then.
  const [showErrors, setShowErrors] = useState(false);
  const titleRef = useRef<MultilingualFieldHandle>(null);
  // Counts the refused publishes of this opening, 0 for none. The marks of the
  // empty stations show only after one.
  const [refusal, setRefusal] = useState(0);
  const [refusalToast, setRefusalToast] = useState(false);
  const addStationRef = useRef<HTMLButtonElement>(null);

  const orgSlug = user?.organization_slug;
  // A draft belongs to one user of one organization.
  const draftKey = user
    ? `${RALLYE_DRAFT_PREFIX}${user.organization_id}_${user.id}_${rallyeId}`
    : null;

  // "Als Kopie bearbeiten": this rallye gets its own copy, which opens
  // for editing; every other rallye keeps the original.
  const handleEditStationAsCopy = async (link: RallyeStationLink) => {
    if (!orgSlug || !rallyeId) return;
    try {
      const updated = await copyRallyeStation(orgSlug, rallyeId, link.link_id);
      await leaveTo(`/stations/${updated.station.id}?rallyeId=${rallyeId}`);
    } catch {
      setError(t('composition.copyFailed'));
    }
  };
  const handleEditChallengeAsCopy = async (
    stationLink: RallyeStationLink,
    challengeLink: RallyeStationChallengeLink,
  ) => {
    if (!orgSlug || !rallyeId) return;
    try {
      const updated = await copyRallyeStationChallenge(
        orgSlug,
        rallyeId,
        stationLink.link_id,
        challengeLink.challenge.id,
      );
      await leaveTo(`/challenges/${updated.challenge.id}?rallyeId=${rallyeId}`);
    } catch {
      setError(t('composition.copyFailed'));
    }
  };
  const isOrgAdmin = user?.role === 'org_admin';
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const activeLang = i18n.language.startsWith('de') ? 'de' : 'en';
  const titleOf = (ml: MultilingualString) => localizedText(ml, activeLang);

  // The form (title, description, switch) takes the server values of the
  // first answer for a rallye, so a load that runs again for the same rallye
  // keeps what the creator typed. The draft of the trip to create a task
  // applies on that first answer too.
  const formAppliedRef = useRef<string | null>(null);

  // The station list has one running number. Each read and each change of the
  // list takes a new one, so an older answer never overwrites a newer state.
  const listSeqRef = useRef(0);
  // Reads without an answer yet. A change overtakes them.
  const pendingReadsRef = useRef(0);
  // Only the newest load ends the spinner, because an older one has no list.
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    if (!orgSlug || !rallyeId) return;
    setLoading(true);
    setError(null);
    const loadSeq = ++loadSeqRef.current;
    // A read that started before belongs to an older state.
    const seq = ++listSeqRef.current;
    try {
      const [r, s] = await Promise.all([
        getRallye(orgSlug, rallyeId),
        listRallyeStations(orgSlug, rallyeId),
      ]);
      const firstAnswer = formAppliedRef.current !== rallyeId;
      formAppliedRef.current = rallyeId;
      setRallye(r);
      if (firstAnswer) {
        const draft = draftKey ? takeRallyeDraft(draftKey, r) : null;
        setTitle(draft?.title ?? r.title);
        setDescription(draft?.description ?? r.description);
        setPublished(draft?.published ?? r.is_published);
      }
      if (seq === listSeqRef.current) {
        setLinks([...s.items].sort((a, b) => a.sort_order - b.sort_order));
        setListedRallyeId(rallyeId);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
    } finally {
      if (loadSeq === loadSeqRef.current) setLoading(false);
    }
  }, [orgSlug, rallyeId, draftKey]);

  // Reads the station list and applies it. Null when a newer read or change
  // came in the meantime.
  const readLinks = useCallback(async () => {
    if (!orgSlug || !rallyeId) return null;
    const seq = ++listSeqRef.current;
    pendingReadsRef.current++;
    try {
      const resp = await listRallyeStations(orgSlug, rallyeId);
      if (seq !== listSeqRef.current) return null;
      const fresh = [...resp.items].sort((a, b) => a.sort_order - b.sort_order);
      setLinks(fresh);
      setListedRallyeId(rallyeId);
      return fresh;
    } finally {
      pendingReadsRef.current--;
    }
  }, [orgSlug, rallyeId]);

  // Reads the stations again without touching the form, so an action on the
  // station list keeps what the creator typed. A failure shows on the page,
  // because the dialog that started the action is closed by then.
  const reloadLinks = useCallback(async () => {
    try {
      await readLinks();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
    }
  }, [readLinks]);

  useEffect(() => {
    void load();
    setDialog(null);
    setDialogBusy(false);
    setRefusal(0);
  }, [load]);

  const metrics = useMemo(() => {
    let challengeCount = 0;
    let points = 0;
    let duration = 0;
    for (const l of links) {
      challengeCount += l.challenge_count;
      points += l.total_points;
      duration += l.total_duration_minutes;
    }
    return { stations: links.length, challenges: challengeCount, points, duration };
  }, [links]);

  const textsDirty =
    !!rallye &&
    (JSON.stringify(title) !== JSON.stringify(rallye.title) ||
      JSON.stringify(description) !== JSON.stringify(rallye.description));
  const isDirty = textsDirty || (!!rallye && published !== rallye.is_published);
  const deTitleMissing = !title.de?.trim();

  // --- Autosave ----------------------------------------------------------
  // The title and the description save themselves a moment after the last
  // change, and before every way off the page. The publish switch saves on the
  // click. Every save waits for the one before, so two never overlap, and each
  // sends the form as it stands when it runs.
  const formRef = useRef({ rallye, title, description, orgSlug, draftKey });
  useLayoutEffect(() => {
    formRef.current = { rallye, title, description, orgSlug, draftKey };
  });
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());

  /**
   * Saves the form. `nextPublished` sets the publication, and without it the
   * publication stays what the server holds. Without a German title the texts
   * stay what the server holds. Resolves with the saved rallye, with null when
   * nothing needed a save, and rejects with the error of the request.
   */
  const persist = useCallback(
    (nextPublished?: boolean, snapshot?: typeof formRef.current): Promise<Rallye | null> => {
      const run = async (): Promise<Rallye | null> => {
        const form = snapshot ?? formRef.current;
        const saved = form.rallye;
        if (!form.orgSlug || !saved) return null;
        const textsValid = !!form.title.de?.trim();
        const body = {
          title: textsValid ? form.title : saved.title,
          description: textsValid ? form.description : saved.description,
          is_published: nextPublished ?? saved.is_published,
        };
        const unchanged =
          JSON.stringify(body.title) === JSON.stringify(saved.title) &&
          JSON.stringify(body.description) === JSON.stringify(saved.description) &&
          body.is_published === saved.is_published;
        if (unchanged) return null;
        setSaving(true);
        try {
          const updated = await updateRallye(form.orgSlug, saved.id, body);
          // The page may show another rallye by now. Its state stays. The ref
          // learns the saved state at once, so a leave right after the save
          // finds nothing unsaved and sends nothing twice.
          if (formRef.current.rallye?.id === updated.id) {
            formRef.current = { ...formRef.current, rallye: updated };
            setRallye(updated);
          }
          return updated;
        } finally {
          setSaving(false);
        }
      };
      const next = saveChainRef.current.then(run, run);
      saveChainRef.current = next.catch(() => undefined);
      return next;
    },
    [],
  );

  // A short pause after the last change of the texts starts the save.
  useEffect(() => {
    if (!textsDirty || deTitleMissing) return;
    const timer = window.setTimeout(() => {
      persist().catch((err: unknown) => {
        setError(err instanceof ApiError ? err.detail : String(err));
      });
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [textsDirty, deTitleMissing, title, description, persist]);

  // Without a German title nothing saves, so the field says why.
  const showTitleErrors = showErrors || (textsDirty && deTitleMissing);

  // Leaving the page, or this rallye for another one, saves what is left. A
  // form without a German title cannot be saved, so it travels as a draft and
  // comes back when the creator opens the rallye again.
  const keepUnsaved = useCallback(
    (form: typeof formRef.current) => {
      const saved = form.rallye;
      if (!saved) return;
      const dirty =
        JSON.stringify(form.title) !== JSON.stringify(saved.title) ||
        JSON.stringify(form.description) !== JSON.stringify(saved.description);
      if (!dirty) return;
      if (form.title.de?.trim()) {
        void persist(undefined, form).catch(() => undefined);
      } else if (form.draftKey) {
        storeRallyeDraft(form.draftKey, {
          title: form.title,
          description: form.description,
          published: saved.is_published,
          updated_at: saved.updated_at,
        });
      }
    },
    [persist],
  );
  useEffect(() => {
    const form = formRef;
    return () => keepUnsaved(form.current);
  }, [rallyeId, keepUnsaved]);

  /** Saves what is unsaved, then goes. A failed save keeps the page open. */
  const leaveTo = async (to: string) => {
    if (textsDirty && !deTitleMissing) {
      try {
        await persist();
      } catch (err) {
        setError(err instanceof ApiError ? err.detail : String(err));
        return;
      }
    }
    navigate(to);
  };

  const loadChallenges = useCallback(
    async (link: RallyeStationLink) => {
      if (!orgSlug || !rallyeId) return;
      try {
        const resp = await listRallyeStationChallenges(orgSlug, rallyeId, link.link_id);
        setChallenges((prev) => ({
          ...prev,
          [link.link_id]: [...resp.items].sort((a, b) => a.sort_order - b.sort_order),
        }));
      } catch (err) {
        setError(err instanceof ApiError ? err.detail : String(err));
      }
    },
    [orgSlug, rallyeId],
  );

  const handleToggleExpand = (link: RallyeStationLink) => {
    const next = !expanded[link.link_id];
    setExpanded((prev) => ({ ...prev, [link.link_id]: next }));
    if (next && challenges[link.link_id] === undefined) {
      void loadChallenges(link);
    }
  };

  // Open on arrival: the first station, and the one named in ?open= (the
  // create-and-link round trip from ChallengeCreate). Each applies once, held in
  // a ref and not in `expanded`, so a station the creator collapses stays so,
  // also when the data loads again.
  const openedRallyeRef = useRef<string | null>(null);
  const consumedOpenRef = useRef<string | null>(null);
  // The page stays mounted when the id changes, so each new id starts over. This
  // effect must stand before the one that opens the stations.
  useEffect(() => {
    openedRallyeRef.current = null;
    consumedOpenRef.current = null;
    setListedRallyeId(null);
    setExpanded({});
  }, [rallyeId]);
  useEffect(() => {
    // Right after the id in the address changes, the old rallye is still here.
    if (!rallye || rallye.id !== rallyeId) return;
    // The first station waits for a list that the page applied, because the
    // rallye can arrive before its list.
    if (listedRallyeId !== rallye.id) return;
    const toOpen = new Set<RallyeStationLink>();
    if (openedRallyeRef.current !== rallye.id) {
      openedRallyeRef.current = rallye.id;
      if (links[0]) toOpen.add(links[0]);
    }
    if (openLinkId && consumedOpenRef.current !== openLinkId) {
      const link = links.find((l) => l.link_id === openLinkId);
      if (link) {
        consumedOpenRef.current = openLinkId;
        toOpen.add(link);
      }
    }
    toOpen.forEach((link) => {
      setExpanded((prev) => ({ ...prev, [link.link_id]: true }));
      if (challenges[link.link_id] === undefined) {
        void loadChallenges(link);
      }
    });
  }, [rallye, rallyeId, listedRallyeId, openLinkId, links, challenges, loadChallenges]);

  // What a refused publish still misses. It follows the data, so a mark goes as
  // soon as its station has a task.
  const emptyLinks = refusal ? links.filter((l) => l.challenge_count === 0) : [];
  const refusalMessage = !refusal
    ? null
    : links.length === 0
      ? t('rallye.detail.publishNeedsStation')
      : emptyLinks.length > 0
        ? t('rallye.detail.publishNeedsTask')
        : null;

  const refusePublish = () => {
    setError(null);
    setNotice(null);
    setRefusal((n) => n + 1);
    setRefusalToast(true);
  };

  // Each refusal moves the focus once to where the work is.
  const handledRefusalRef = useRef(0);
  useEffect(() => {
    if (!refusal) {
      handledRefusalRef.current = 0;
      return;
    }
    if (handledRefusalRef.current === refusal) return;
    handledRefusalRef.current = refusal;
    if (links.length === 0) {
      addStationRef.current?.focus();
      return;
    }
    const first = links.find((l) => l.challenge_count === 0);
    if (!first) return;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    document
      .getElementById(stationCardId(first.link_id))
      ?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
    const target = expanded[first.link_id] ? stationAddTaskId : stationToggleId;
    // Without this option the focus jumps there and stops the smooth scroll.
    document.getElementById(target(first.link_id))?.focus({ preventScroll: true });
  }, [refusal, links, expanded]);

  // Someone else changed the rallye: read the stations again, so the marks show
  // what the server saw. The form stays as the creator left it.
  const reloadRefusedStations = async () => {
    const fresh = await readLinks();
    setChallenges((prev) => {
      const next = { ...prev };
      for (const l of fresh ?? []) {
        if (l.challenge_count === 0 && next[l.link_id]) next[l.link_id] = [];
      }
      return next;
    });
    refusePublish();
  };

  const cannotPublish = links.length === 0 || links.some((l) => l.challenge_count === 0);

  // A failed save keeps the form as the creator left it. A refused publication
  // marks what is missing.
  const showSaveError = async (err: unknown) => {
    if (err instanceof ApiError && PUBLISH_REFUSALS.includes(err.errorCode ?? '')) {
      await reloadRefusedStations().catch((reloadError: unknown) => {
        setError(reloadError instanceof ApiError ? reloadError.detail : String(reloadError));
      });
    } else {
      setError(err instanceof ApiError ? err.detail : String(err));
    }
  };

  // `publishNow` is "Speichern und veröffentlichen". "Speichern" saves what is
  // still unsaved at once and confirms.
  const handleSave = async (publishNow = false) => {
    if (!orgSlug || !rallyeId || !rallye) return;
    if (deTitleMissing) {
      setShowErrors(true);
      titleRef.current?.focus();
      return;
    }
    if (publishNow && !rallye.is_published && cannotPublish) {
      refusePublish();
      return;
    }
    setError(null);
    const wasPublished = rallye.is_published;
    try {
      const updated = await persist(publishNow ? true : undefined);
      setRefusal(0);
      if (updated) setPublished(updated.is_published);
      setNotice(
        updated && updated.is_published !== wasPublished
          ? t(updated.is_published ? 'rallye.detail.publishedNow' : 'rallye.detail.unpublishedNow')
          : t('saved'),
      );
    } catch (err) {
      await showSaveError(err);
    }
  };

  // The switch saves on the click. A refused publication leaves it off.
  const handlePublishSwitch = async (next: boolean) => {
    if (!rallye) return;
    if (next && cannotPublish) {
      refusePublish();
      return;
    }
    setPublished(next);
    setError(null);
    try {
      const updated = await persist(next);
      setRefusal(0);
      if (updated) {
        setPublished(updated.is_published);
        setNotice(
          t(updated.is_published ? 'rallye.detail.publishedNow' : 'rallye.detail.unpublishedNow'),
        );
      }
    } catch (err) {
      setPublished(formRef.current.rallye?.is_published ?? false);
      await showSaveError(err);
    }
  };

  const handleDelete = async () => {
    if (!orgSlug || !rallyeId) return;
    setDialogBusy(true);
    try {
      await deleteRallye(orgSlug, rallyeId);
      navigate('/rallyes');
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
      setDialogBusy(false);
      setDialog(null);
    }
  };

  const handleDuplicate = async () => {
    if (!orgSlug || !rallyeId) return;
    setDialogBusy(true);
    try {
      // The copy takes what the server holds, so the texts save first.
      if (textsDirty && !deTitleMissing) await persist();
      const copy = await duplicateRallye(orgSlug, rallyeId);
      navigate(`/rallyes/${copy.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
      setDialogBusy(false);
      setDialog(null);
    }
  };

  // The import and the removals refresh the list of stations only. They leave
  // the form alone: an unsaved title, description or switch must survive them.
  const handleImportStation = async (stationId: string) => {
    if (!orgSlug || !rallyeId) return;
    await importStation(orgSlug, rallyeId, { station_id: stationId });
    setImportOpen(false);
    await reloadLinks();
  };

  const handleUnlink = async () => {
    if (!orgSlug || !rallyeId || !toUnlink) return;
    setUnlinking(true);
    try {
      await unlinkStation(orgSlug, rallyeId, toUnlink.station.id);
      listSeqRef.current++;
      setLinks((prev) => prev.filter((l) => l.link_id !== toUnlink.link_id));
      setToUnlink(null);
      // The overtaken read may hold other news, such as an imported station.
      if (pendingReadsRef.current > 0) void reloadLinks();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
    } finally {
      setUnlinking(false);
    }
  };

  const handleImportChallenge = async (challengeId: string) => {
    if (!orgSlug || !rallyeId || !importChallengeFor) return;
    const target = importChallengeFor;
    await importChallengeToRallyeStation(orgSlug, rallyeId, target.link_id, {
      challenge_id: challengeId,
    });
    setImportChallengeFor(null);
    await loadChallenges(target);
    await reloadLinks();
  };

  const handleUnlinkChallenge = async () => {
    if (!orgSlug || !rallyeId || !toUnlinkChallenge) return;
    const { station, challenge } = toUnlinkChallenge;
    setUnlinkingChallenge(true);
    try {
      await unlinkRallyeStationChallenge(orgSlug, rallyeId, station.link_id, challenge.challenge.id);
      setChallenges((prev) => ({
        ...prev,
        [station.link_id]: (prev[station.link_id] ?? []).filter(
          (l) => l.link_id !== challenge.link_id,
        ),
      }));
      setToUnlinkChallenge(null);
      await reloadLinks();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : String(err));
    } finally {
      setUnlinkingChallenge(false);
    }
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    setActiveStationId(null);
    const { active, over } = event;
    if (!over || active.id === over.id || !orgSlug || !rallyeId) return;
    const ids = links.map((l) => l.station.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from === -1 || to === -1) return;
    const nextIds = [...ids];
    nextIds.splice(from, 1);
    nextIds.splice(to, 0, String(active.id));

    const prev = links;
    const overtakesRead = pendingReadsRef.current > 0;
    const seq = ++listSeqRef.current;
    const reordered = nextIds
      .map((id) => links.find((l) => l.station.id === id))
      .filter((l): l is RallyeStationLink => !!l);
    setLinks(reordered);
    setReordering(true);
    setError(null);
    try {
      const resp = await reorderStations(orgSlug, rallyeId, nextIds);
      if (seq === listSeqRef.current) {
        setLinks([...resp.items].sort((a, b) => a.sort_order - b.sort_order));
      } else {
        void reloadLinks();
      }
    } catch (err) {
      const newest = seq === listSeqRef.current;
      if (newest) setLinks(prev);
      if (!newest || overtakesRead) void reloadLinks();
      setError(err instanceof ApiError ? err.detail : String(err));
    } finally {
      setReordering(false);
    }
  };

  const handleChallengeDragEnd = async (link: RallyeStationLink, event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || !orgSlug || !rallyeId) return;
    const current = challenges[link.link_id] ?? [];
    const ids = current.map((l) => l.challenge.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from === -1 || to === -1) return;
    const nextIds = [...ids];
    nextIds.splice(from, 1);
    nextIds.splice(to, 0, String(active.id));

    const reordered = nextIds
      .map((id) => current.find((l) => l.challenge.id === id))
      .filter((l): l is RallyeStationChallengeLink => !!l);
    setChallenges((prev) => ({ ...prev, [link.link_id]: reordered }));
    setReorderingChallenges((prev) => ({ ...prev, [link.link_id]: true }));
    setError(null);
    try {
      const resp = await reorderRallyeStationChallenges(orgSlug, rallyeId, link.link_id, nextIds);
      setChallenges((prev) => ({
        ...prev,
        [link.link_id]: [...resp.items].sort((a, b) => a.sort_order - b.sort_order),
      }));
    } catch (err) {
      setChallenges((prev) => ({ ...prev, [link.link_id]: current }));
      setError(err instanceof ApiError ? err.detail : String(err));
    } finally {
      setReorderingChallenges((prev) => ({ ...prev, [link.link_id]: false }));
    }
  };

  if (loading) return <LoadingSpinner />;
  if (!rallye) {
    return (
      <Box>
        <ErrorAlert message={error ?? 'Rallye not found'} onRetry={load} />
      </Box>
    );
  }

  return (
    <Box>
      <BackLink
        to="/rallyes"
        label={t('rallye.detail.backToList')}
        onClick={(event) => {
          if (!textsDirty || deTitleMissing) return;
          event.preventDefault();
          void leaveTo('/rallyes');
        }}
      />
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' }, mb: 3 }}
      >
        <Box>
          <Typography variant="h2" component="h1">
            {titleOf(rallye.title) || t('rallye.detail.title')}
          </Typography>
          <Chip
            label={
              rallye.is_published ? t('rallye.list.filter.published') : t('rallye.list.filter.draft')
            }
            color={rallye.is_published ? 'success' : 'default'}
            size="small"
            sx={{ mt: 1 }}
          />
        </Box>
        {/* The buttons wrap on a phone, so the row never widens the page. */}
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Button
            startIcon={<ContentCopyIcon />}
            variant="outlined"
            onClick={() => setDialog('duplicate')}
          >
            {t('rallye.detail.duplicate')}
          </Button>
          <ContentExportButton
            kind="rallye"
            id={rallye.id}
            unsavedChanges={isDirty}
            onError={setError}
          />
          <Button
            startIcon={<DeleteIcon />}
            color="error"
            variant="outlined"
            onClick={() => setDialog('delete')}
          >
            {t('rallye.detail.archive')}
          </Button>
        </Stack>
      </Stack>

      {error && <ErrorAlert message={error} />}
      {/* The key mounts it anew, so a second refusal is announced again. */}
      {refusalMessage && <ErrorAlert key={refusal} message={refusalMessage} />}

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(4, 1fr)' },
          gap: 2,
          mb: 3,
        }}
      >
        {[
          { label: t('composition.metrics.stations'), value: metrics.stations, accent: 'primary.main' },
          { label: t('composition.metrics.challenges'), value: metrics.challenges, accent: 'tertiary.main' },
          { label: t('composition.metrics.points'), value: metrics.points, accent: 'secondary.dark' },
          { label: t('composition.metrics.duration'), value: metrics.duration, accent: 'primary.main' },
        ].map((m) => (
          // The accent lives on the tile's left edge, never on the number. As a
          // text colour, `secondary.dark` and `tertiary.main` miss 4.5:1 on the
          // card surface; a 4px border carries the same per-tile distinction and
          // is a non-text UI element.
          <Card
            key={m.label}
            variant="outlined"
            sx={{ borderRadius: 2, borderLeft: '4px solid', borderLeftColor: m.accent }}
          >
            <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
              <Typography variant="caption" color="text.secondary">
                {m.label}
              </Typography>
              <Typography
                variant="h4"
                component="div"
                sx={{ fontWeight: 700, color: 'text.primary', lineHeight: 1.1, mt: 0.5 }}
              >
                {m.value}
              </Typography>
            </CardContent>
          </Card>
        ))}
      </Box>

      <Card sx={{ mb: 3 }}>
        <CardContent>
          <Stack spacing={3}>
            <MultilingualField
              ref={titleRef}
              value={title}
              onChange={setTitle}
              label={t('rallye.create.titleLabel')}
              required
              showErrors={showTitleErrors}
            />
            <MultilingualField
              value={description}
              onChange={setDescription}
              label={t('rallye.create.descriptionLabel')}
              richText
            />
            <Typography variant="caption" color="text.secondary">
              {t('rallye.detail.languagesHint')}
              {isOrgAdmin && (
                <>
                  {' '}
                  <Link component={RouterLink} to="/admin/settings">
                    {t('rallye.detail.languagesHintLink')}
                  </Link>
                </>
              )}
            </Typography>
            <Divider />
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={2}
              sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
            >
              {/* The label names the state and stays put. Naming the *action*
                  ("Veröffentlichen" / "Veröffentlichung zurückziehen") would
                  flip it with the switch, and read together with the switch
                  position it would say the opposite of the truth. The switch
                  position carries on or off, and the helper text says what
                  switching off costs. */}
              <Stack spacing={0.5}>
                <FormControlLabel
                  control={
                    <Switch
                      checked={published}
                      onChange={(e) => void handlePublishSwitch(e.target.checked)}
                      disabled={saving}
                    />
                  }
                  label={t('rallye.detail.publishedLabel')}
                />
                <Typography variant="caption" color="text.secondary">
                  {published
                    ? t('rallye.detail.unpublishConsequence')
                    : t('rallye.detail.publishConsequence')}
                </Typography>
              </Stack>
              <Stack spacing={0.5} sx={{ alignItems: { sm: 'flex-end' } }}>
                <Button
                  variant="contained"
                  onClick={() => void handleSave()}
                  disabled={!isDirty || saving}
                >
                  {t('actions.save', { ns: 'common' })}
                </Button>
                <Typography variant="caption" color="text.secondary" role="status">
                  {saving
                    ? t('rallye.detail.autosave.saving')
                    : textsDirty && deTitleMissing
                      ? t('rallye.detail.autosave.titleMissing')
                      : textsDirty
                        ? t('rallye.detail.autosave.pending')
                        : t('rallye.detail.autosave.saved')}
                </Typography>
              </Stack>
            </Stack>
          </Stack>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
            <Typography variant="h5" component="h2">
              {t('composition.stationsAndChallenges')}
            </Typography>
            <IconButton
              ref={addStationRef}
              color="primary"
              onClick={() => setAddOpen(true)}
              aria-label={t('station.list.addButton')}
            >
              <AddIcon />
            </IconButton>
          </Stack>

          {links.length === 0 ? (
            <Typography variant="body2" color="text.secondary">
              {t('station.list.empty')}
            </Typography>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              modifiers={[restrictToVerticalAxis, restrictToParentElement]}
              accessibility={sortableA11y(
                links.map((l) => ({ id: l.station.id, label: titleOf(l.station.title) || l.station.id })),
                t,
              )}
              onDragStart={(e: DragStartEvent) => setActiveStationId(String(e.active.id))}
              onDragEnd={handleDragEnd}
              onDragCancel={() => setActiveStationId(null)}
            >
              <SortableContext
                items={links.map((l) => l.station.id)}
                strategy={verticalListSortingStrategy}
              >
                <Box sx={{ opacity: reordering ? 0.7 : 1, transition: 'opacity 0.15s' }}>
                  {links.map((l, idx) => {
                    const stationChallenges = challenges[l.link_id];
                    return (
                      <SortableStationRow
                        key={l.link_id}
                        link={l}
                        index={idx}
                        label={titleOf(l.station.title) || l.station.id}
                        secondary={l.station.address ?? excerpt(titleOf(l.station.description))}
                        missingTask={emptyLinks.includes(l)}
                        expanded={!!expanded[l.link_id]}
                        onToggle={() => handleToggleExpand(l)}
                        onOpen={() => void leaveTo(`/stations/${l.station.id}?rallyeId=${rallyeId}`)}
                        onRemove={() => setToUnlink(l)}
                        onEditCopy={() => setCopyTarget(l)}
                        onAddChallenge={() => setAddChallengeFor(l)}
                        dragHandleLabel={t('station.list.reorderHandle')}
                        removeLabel={t('composition.unlinkStation')}
                        expandLabel={t('composition.toggleChallenges')}
                      >
                        {stationChallenges === undefined ? (
                          <LoadingSpinner />
                        ) : stationChallenges.length === 0 ? (
                          <Typography
                            variant="body2"
                            color="text.secondary"
                            sx={{ px: 2, py: 1 }}
                          >
                            {t('composition.noChallenges')}
                          </Typography>
                        ) : (
                          <DndContext
                            sensors={sensors}
                            collisionDetection={closestCenter}
                            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
                            accessibility={sortableA11y(
                              stationChallenges.map((c) => ({
                                id: c.challenge.id,
                                label: titleOf(c.challenge.title) || c.challenge.id,
                              })),
                              t,
                            )}
                            onDragEnd={(e) => handleChallengeDragEnd(l, e)}
                          >
                            <SortableContext
                              items={stationChallenges.map((c) => c.challenge.id)}
                              strategy={verticalListSortingStrategy}
                            >
                              <Box
                                sx={{
                                  opacity: reorderingChallenges[l.link_id] ? 0.7 : 1,
                                  transition: 'opacity 0.15s',
                                }}
                              >
                                {stationChallenges.map((c, cIdx) => {
                                  const pts =
                                    typeof c.challenge.scoring_rules?.max_points === 'number'
                                      ? c.challenge.scoring_rules.max_points
                                      : 0;
                                  const time = c.challenge.time_estimate_minutes ?? 0;
                                  const task = resolveTaskText(c.challenge.instructions, activeLang);
                                  return (
                                    <SortableChallengeRow
                                      key={c.link_id}
                                      link={c}
                                      index={cIdx}
                                      label={titleOf(c.challenge.title) || c.challenge.id}
                                      typeLabel={t(`challenge.types.${c.challenge.challenge_type}`)}
                                      metrics={t('composition.challengeMetrics', {
                                        points: pts,
                                        minutes: time,
                                      })}
                                      taskText={task.text}
                                      orgSlug={orgSlug}
                                      taskDir={dirAttr(task.locale)}
                                      taskLabel={t('composition.taskLabel')}
                                      taskToggleLabel={t('composition.toggleTask')}
                                      onRemove={() =>
                                        setToUnlinkChallenge({ station: l, challenge: c })
                                      }
                                      onOpen={() =>
                                        void leaveTo(`/challenges/${c.challenge.id}?rallyeId=${rallyeId}`)
                                      }
                                      onEditCopy={() => void handleEditChallengeAsCopy(l, c)}
                                      dragHandleLabel={t('station.detail.challengeReorderHandle')}
                                      removeLabel={t('composition.removeChallenge')}
                                      editLabel={t('composition.editChallenge')}
                                    />
                                  );
                                })}
                              </Box>
                            </SortableContext>
                          </DndContext>
                        )}
                      </SortableStationRow>
                    );
                  })}
                </Box>
              </SortableContext>
              <DragOverlay>
                {(() => {
                  if (!activeStationId) return null;
                  const idx = links.findIndex((l) => l.station.id === activeStationId);
                  const l = links[idx];
                  if (!l) return null;
                  const isExp = !!expanded[l.link_id];
                  const chs = challenges[l.link_id];
                  // A non-interactive clone of the row so the drag preview looks
                  // exactly like the real card — icons included, and expanded
                  // stations stay expanded.
                  return (
                    <Card
                      variant="outlined"
                      sx={{ borderRadius: 2, boxShadow: 6, pointerEvents: 'none' }}
                    >
                      <Box sx={stationRowSx}>
                        <StationHeaderContent
                          link={l}
                          index={idx}
                          label={titleOf(l.station.title) || l.station.id}
                          secondary={l.station.address ?? excerpt(titleOf(l.station.description))}
                        />
                        <Stack direction="row" spacing={0.5} sx={stationActionsSx}>
                          <IconButton color="error" component="span">
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                          <IconButton component="span">
                            <EditIcon fontSize="small" />
                          </IconButton>
                          <IconButton component="span">
                            {isExp ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                          </IconButton>
                          <IconButton component="span" sx={{ cursor: 'grabbing' }}>
                            <DragIndicatorIcon />
                          </IconButton>
                        </Stack>
                      </Box>
                      {isExp && (
                        <>
                          <Box sx={{ pb: 1, bgcolor: 'action.hover' }}>
                            {chs && chs.length > 0 ? (
                              chs.map((c, i) => (
                                <Box
                                  key={c.link_id}
                                  sx={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 1,
                                    py: 0.75,
                                    pl: 4,
                                    pr: 1,
                                  }}
                                >
                                  <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                                    <Typography variant="body2" noWrap>
                                      {`${i + 1}. ${titleOf(c.challenge.title) || c.challenge.id}`}
                                    </Typography>
                                    <Typography variant="caption" color="text.secondary">
                                      {t('composition.challengeMetrics', {
                                        points:
                                          typeof c.challenge.scoring_rules?.max_points === 'number'
                                            ? c.challenge.scoring_rules.max_points
                                            : 0,
                                        minutes: c.challenge.time_estimate_minutes ?? 0,
                                      })}
                                    </Typography>
                                  </Box>
                                  <Chip
                                    label={t(`challenge.types.${c.challenge.challenge_type}`)}
                                    size="small"
                                  />
                                  <IconButton component="span" color="error">
                                    <DeleteIcon fontSize="small" />
                                  </IconButton>
                                  <IconButton component="span" sx={{ cursor: 'grabbing' }}>
                                    <DragIndicatorIcon fontSize="small" />
                                  </IconButton>
                                </Box>
                              ))
                            ) : (
                              <Typography variant="body2" color="text.secondary" sx={{ px: 2, py: 1 }}>
                                {t('composition.noChallenges')}
                              </Typography>
                            )}
                            <Button size="small" startIcon={<AddIcon />} sx={{ mt: 1, ml: 4 }}>
                              {t('composition.addChallenge')}
                            </Button>
                          </Box>
                        </>
                      )}
                    </Card>
                  );
                })()}
              </DragOverlay>
            </DndContext>
          )}
        </CardContent>
      </Card>

      {/* In a column the buttons take the full width. */}
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        sx={{ justifyContent: 'flex-end', mt: 3 }}
      >
        <Button
          variant={rallye.is_published ? 'contained' : 'outlined'}
          onClick={() => void handleSave()}
          disabled={saving}
        >
          {t('actions.save', { ns: 'common' })}
        </Button>
        {!rallye.is_published && (
          <Button variant="contained" onClick={() => void handleSave(true)} disabled={saving}>
            {t('rallye.detail.saveAndPublish')}
          </Button>
        )}
      </Stack>

      <AddChoiceDialog
        open={addOpen}
        title={t('station.addPopup.title')}
        subtitle={t('station.addPopup.subtitle')}
        createLabel={t('station.addPopup.createNew')}
        createDescription={t('station.addPopup.createNewDesc')}
        importLabel={t('station.addPopup.importExisting')}
        importDescription={t('station.addPopup.importExistingDesc')}
        onCreateNew={() => {
          setAddOpen(false);
          void leaveTo(`/stations/new?rallyeId=${rallyeId}`);
        }}
        onImportExisting={() => {
          setAddOpen(false);
          setImportOpen(true);
        }}
        onCancel={() => setAddOpen(false)}
      />

      <ImportStationDialog
        open={importOpen}
        linkedStationIds={links.map((l) => l.station.id)}
        onCancel={() => setImportOpen(false)}
        onImport={handleImportStation}
      />

      <AddChoiceDialog
        open={!!addChallengeFor}
        title={t('challenge.addPopup.title')}
        subtitle={t('challenge.addPopup.subtitle')}
        createLabel={t('challenge.addPopup.createNew')}
        createDescription={t('challenge.addPopup.createNewDesc')}
        importLabel={t('challenge.addPopup.importExisting')}
        importDescription={t('challenge.addPopup.importExistingDesc')}
        onCreateNew={() => {
          const target = addChallengeFor;
          setAddChallengeFor(null);
          if (target && rallyeId) {
            // This trip leaves the page and saves first. A form without a
            // German title travels as a draft instead and comes back.
            void leaveTo(`/challenges/new?rallyeId=${rallyeId}&rallyeStationId=${target.link_id}`);
          }
        }}
        onImportExisting={() => {
          setImportChallengeFor(addChallengeFor);
          setAddChallengeFor(null);
        }}
        onCancel={() => setAddChallengeFor(null)}
      />

      <ImportChallengeDialog
        open={!!importChallengeFor}
        stationId={importChallengeFor?.station.id}
        linkedChallengeIds={
          importChallengeFor
            ? (challenges[importChallengeFor.link_id] ?? []).map((c) => c.challenge.id)
            : []
        }
        onCancel={() => setImportChallengeFor(null)}
        onImport={handleImportChallenge}
      />

      <Snackbar
        open={notice !== null}
        autoHideDuration={4000}
        onClose={(_, reason) => {
          if (reason !== 'clickaway') setNotice(null);
        }}
        message={notice}
      />
      {/* The alert stands at the top of the page, often out of view. This copy is
          for the eye only, so it has no alert role. */}
      <Snackbar
        open={refusalToast && refusalMessage !== null}
        autoHideDuration={6000}
        onClose={(_, reason) => {
          if (reason !== 'clickaway') setRefusalToast(false);
        }}
      >
        <SnackbarContent role="presentation" message={refusalMessage} />
      </Snackbar>
      <ConfirmDialog
        open={copyTarget !== null}
        title={t('composition.editAsCopy')}
        message={t('composition.editAsCopyConfirm')}
        confirmLabel={t('composition.editAsCopyConfirmButton')}
        onConfirm={() => {
          const link = copyTarget;
          setCopyTarget(null);
          if (link) void handleEditStationAsCopy(link);
        }}
        onCancel={() => setCopyTarget(null)}
      />

      <ConfirmDialog
        open={dialog === 'delete'}
        title={t('rallye.detail.archive')}
        message={t('rallye.detail.archiveConfirm')}
        destructive
        loading={dialogBusy}
        confirmLabel={t('archive.archive')}
        onConfirm={handleDelete}
        onCancel={() => setDialog(null)}
      />

      <ConfirmDialog
        open={dialog === 'duplicate'}
        title={t('rallye.detail.duplicate')}
        message={t('rallye.detail.duplicateConfirm')}
        confirmLabel={t('rallye.detail.duplicate')}
        loading={dialogBusy}
        onConfirm={handleDuplicate}
        onCancel={() => setDialog(null)}
      />

      <ConfirmDialog
        open={!!toUnlink}
        title={t('composition.unlinkStation')}
        message={`${t('composition.unlinkStationConfirm')} ${t('composition.unlinkStationRunsNote')}`}
        destructive
        loading={unlinking}
        confirmLabel={t('composition.unlinkStation')}
        onConfirm={handleUnlink}
        onCancel={() => setToUnlink(null)}
      />

      <ConfirmDialog
        open={!!toUnlinkChallenge}
        title={t('composition.removeChallenge')}
        message={t('composition.removeChallengeConfirm')}
        destructive
        loading={unlinkingChallenge}
        confirmLabel={t('composition.removeChallenge')}
        onConfirm={handleUnlinkChallenge}
        onCancel={() => setToUnlinkChallenge(null)}
      />
    </Box>
  );
};

export default RallyeDetail;
